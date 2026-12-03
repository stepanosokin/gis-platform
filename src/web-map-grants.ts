import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

const requestLifetime = 5 * 60;
const accessLifetime = 5 * 60;
const grantLifetime = 8 * 60 * 60;
const pollInterval = 5;
const userCodeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const maxGrants = 4096;
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const secret = () => randomBytes(32).toString('base64url');
export const deviceCodePattern = /^[A-Za-z0-9_-]{43}$/;
const webMapTokenPrefix = 'gwm_';
const tokenPattern = /^gwm_[A-Za-z0-9_-]{43}$/;
export const isWebMapToken = (value: string) => tokenPattern.test(value);
const refreshPrefix = 'gwr_';
export const refreshNoncePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const refreshTokenPattern = /^(gwr_([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.[A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const refreshSignature = (key: string, token: string) => createHmac('sha256', key)
  .update('gis/web-map-refresh/v1:' + token).digest();

function makeRefreshToken(key: string, id: string, randomSecret: string) {
  const unsignedToken = refreshPrefix + id + '.' + randomSecret;
  return unsignedToken + '.' + refreshSignature(key, unsignedToken).toString('base64url');
}

function refreshGrantId(key: string, token: string) {
  const match = refreshTokenPattern.exec(token);
  const [, unsignedToken, id, signature] = match ?? [];
  if (!unsignedToken || !signature) return;
  const expected = refreshSignature(key, unsignedToken).toString('base64url');
  if (timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return id;
}

export async function prepareWebMapGrants(pool: Pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS web_map_grant (
      id uuid PRIMARY KEY,
      resource text NOT NULL,
      device_hash text NOT NULL UNIQUE,
      user_code text NOT NULL UNIQUE,
      requested text[] NOT NULL,
      expires_at timestamptz NOT NULL,
      poll_after timestamptz NOT NULL,
      poll_interval integer NOT NULL,
      decision text CHECK (decision IN ('allow', 'deny')),
      user_id text REFERENCES "user"(id) ON DELETE CASCADE,
      approved text[] NOT NULL DEFAULT '{}',
      access_hash text UNIQUE,
      access_expires_at timestamptz
    );
    ALTER TABLE web_map_grant
      ADD COLUMN IF NOT EXISTS grant_expires_at timestamptz,
      ADD COLUMN IF NOT EXISTS refresh_hash text,
      ADD COLUMN IF NOT EXISTS previous_refresh_hash text,
      ADD COLUMN IF NOT EXISTS refresh_nonce_hash text,
      ADD COLUMN IF NOT EXISTS previous_access_hash text,
      ADD COLUMN IF NOT EXISTS previous_access_expires_at timestamptz;
    CREATE UNIQUE INDEX IF NOT EXISTS web_map_grant_previous_access ON web_map_grant(previous_access_hash);
    CREATE INDEX IF NOT EXISTS web_map_grant_reader ON web_map_grant(user_id);
    CREATE OR REPLACE FUNCTION gis_invalidate_web_map_grants(subject text) RETURNS void
    LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM id FROM "user" WHERE id = subject FOR UPDATE;
      DELETE FROM web_map_grant WHERE user_id = subject;
    END;
    $$;
    CREATE OR REPLACE FUNCTION gis_invalidate_web_map_on_password_change() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM gis_invalidate_web_map_grants(NEW."userId");
      RETURN NEW;
    END;
    $$;
    CREATE OR REPLACE FUNCTION gis_invalidate_web_map_on_block() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM gis_invalidate_web_map_grants(NEW.id);
      RETURN NEW;
    END;
    $$;
    CREATE OR REPLACE TRIGGER gis_web_map_password_change AFTER UPDATE OF password ON account
      FOR EACH ROW WHEN (NEW."providerId" = 'credential' AND OLD.password IS DISTINCT FROM NEW.password)
      EXECUTE FUNCTION gis_invalidate_web_map_on_password_change();
    CREATE OR REPLACE TRIGGER gis_web_map_user_block AFTER UPDATE OF active ON "user"
      FOR EACH ROW WHEN (OLD.active AND NOT NEW.active)
      EXECUTE FUNCTION gis_invalidate_web_map_on_block();
  `);
}

async function transaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  let discard: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = new Error('Could not roll back the web map grant transaction.');
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function createWebMapRequest(pool: Pool, resource: string, requested: string[]) {
  return transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('gis.web_map_request_admission'))");
    await client.query(`
      DELETE FROM web_map_grant
      WHERE GREATEST(expires_at, access_expires_at, grant_expires_at) <= clock_timestamp()
    `);
    const capacity = await client.query('SELECT 1 WHERE (SELECT COUNT(*) FROM web_map_grant) < $1', [maxGrants]);
    if (capacity.rowCount) return insertWebMapRequest(client, resource, requested);
  });
}

async function insertWebMapRequest(client: PoolClient, resource: string, requested: string[]) {
  const id = randomUUID();
  const deviceCode = secret();
  for (let attempt = 0; attempt < 3; attempt++) {
    const characters = Array.from({ length: 8 }, () => userCodeAlphabet[randomInt(userCodeAlphabet.length)]).join('');
    const userCode = characters.slice(0, 4) + '-' + characters.slice(4);
    const stored = await client.query(`
      INSERT INTO web_map_grant (id, resource, device_hash, user_code, requested, expires_at, poll_after, poll_interval)
      VALUES ($1, $2, $3, $4, $5, clock_timestamp() + $6::integer * interval '1 second',
        clock_timestamp() + $7::integer * interval '1 second', $7)
      ON CONFLICT (user_code) DO NOTHING
    `, [id, resource, hash(deviceCode), userCode, requested, requestLifetime, pollInterval]);
    if (stored.rowCount) return { id, device_code: deviceCode, user_code: userCode,
      expires_in: requestLifetime, interval: pollInterval };
  }
}

export async function readWebMapRequest(pool: Pool, resource: string, id: string) {
  const result = await pool.query<{ user_code: string; requested: string[] }>(`
    SELECT user_code, requested FROM web_map_grant
    WHERE id = $1 AND resource = $2 AND decision IS NULL AND expires_at > now()
  `, [id, resource]);
  return result.rows[0];
}

export async function decideWebMapRequest(pool: Pool, resource: string, id: string,
  session: { userId: string; sessionId: string }, approved: string[]) {
  return transaction(pool, async (client) => {
    const user = await client.query('SELECT id FROM "user" WHERE id = $1 AND active AND "emailVerified" FOR UPDATE',
      [session.userId]);
    if (!user.rowCount) return false;
    // The session query needs a fresh snapshot after any password change holding the user lock.
    const result = await client.query(`
      UPDATE web_map_grant SET decision = $3, user_id = $4, approved = $5
      WHERE id = $1 AND resource = $2 AND decision IS NULL AND expires_at > clock_timestamp()
      AND $5::text[] <@ requested
      AND EXISTS (
        SELECT 1 FROM session WHERE id = $6 AND "userId" = $4 AND "expiresAt" > clock_timestamp()
      )
    `, [id, resource, approved.length ? 'allow' : 'deny', session.userId, approved, session.sessionId]);
    return result.rowCount === 1;
  });
}

export async function pollWebMapRequest(pool: Pool, resource: string, deviceCode: string, signingKey: string) {
  const accessToken = webMapTokenPrefix + secret();
  return transaction(pool, async (client) => {
    // Taking the row lock before applying the decision makes exchange single-use across concurrent polls.
    const result = await client.query<{ id: string; outcome: string; approved: string[] }>(`
    WITH current_request AS (
      SELECT id, decision, access_hash, poll_interval, poll_after > clock_timestamp() AS too_soon
      FROM web_map_grant WHERE device_hash = $1 AND resource = $2 AND expires_at > clock_timestamp()
      FOR UPDATE
    )
    UPDATE web_map_grant AS grant_request
    SET poll_interval = current_request.poll_interval + CASE WHEN too_soon THEN 5 ELSE 0 END,
        poll_after = clock_timestamp() +
          (current_request.poll_interval + CASE WHEN too_soon THEN 5 ELSE 0 END) * interval '1 second',
        access_hash = CASE WHEN NOT too_soon AND current_request.decision = 'allow'
          THEN $3 ELSE grant_request.access_hash END,
        access_expires_at = CASE WHEN NOT too_soon AND current_request.decision = 'allow'
          THEN clock_timestamp() + $4::integer * interval '1 second' ELSE grant_request.access_expires_at END,
        grant_expires_at = CASE WHEN NOT too_soon AND current_request.decision = 'allow'
          THEN clock_timestamp() + $5::integer * interval '1 second' ELSE grant_request.grant_expires_at END
    FROM current_request WHERE grant_request.id = current_request.id AND current_request.access_hash IS NULL
    RETURNING CASE WHEN too_soon THEN 'slow_down'
      WHEN current_request.decision IS NULL THEN 'authorization_pending'
      WHEN current_request.decision = 'deny' THEN 'access_denied' ELSE 'issued' END AS outcome,
      grant_request.id, grant_request.approved
    `, [hash(deviceCode), resource, hash(accessToken), accessLifetime, grantLifetime]);
    const row = result.rows[0];
    if (row?.outcome !== 'issued') return { error: row?.outcome ?? 'expired_token' };
    const refreshToken = makeRefreshToken(signingKey, row.id, secret());
    await client.query('UPDATE web_map_grant SET refresh_hash = $2 WHERE id = $1', [row.id, hash(refreshToken)]);
    return { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: accessLifetime,
      grant_expires_in: grantLifetime, publication_ids: row.approved };
  });
}

type TokenTiming = {
  approved: string[];
  expires_in: number;
  grant_expires_in: number;
};

type Renewal = TokenTiming & {
  refresh_hash: string;
  previous_refresh_hash: string | null;
  refresh_nonce_hash: string | null;
};

export async function refreshWebMapGrant(pool: Pool, resource: string, token: string, nonce: string, signingKey: string) {
  const id = refreshGrantId(signingKey, token);
  if (!id) return { error: 'invalid_grant' };
  const digest = hash(token);
  const nonceDigest = hash(nonce);
  // The same operation can recover a lost response without storing plaintext secrets.
  const deriveRetrySecret = (prefix: string) => createHmac('sha256', token).update(prefix + nonce).digest('base64url');
  const accessToken = webMapTokenPrefix + deriveRetrySecret(webMapTokenPrefix);
  const refreshToken = makeRefreshToken(signingKey, id, deriveRetrySecret(refreshPrefix));
  return transaction(pool, async (client) => {
    const deadlines = `
      GREATEST(0, CEIL(EXTRACT(EPOCH FROM access_expires_at - clock_timestamp())))::integer AS expires_in,
      GREATEST(0, CEIL(EXTRACT(EPOCH FROM grant_expires_at - clock_timestamp())))::integer AS grant_expires_in
    `;
    const result = await client.query<Renewal>(`
      SELECT approved, refresh_hash, previous_refresh_hash, refresh_nonce_hash, ${deadlines}
      FROM web_map_grant WHERE resource = $1 AND id = $2 AND grant_expires_at > clock_timestamp()
      FOR UPDATE
    `, [resource, id]);
    const row = result.rows[0];
    if (!row) return { error: 'invalid_grant' };
    let issued: TokenTiming = row;
    if (row.refresh_hash === digest) {
      const updated = await client.query<TokenTiming>(`
        UPDATE web_map_grant
        SET previous_access_hash = access_hash, previous_access_expires_at = access_expires_at,
            access_hash = $2, access_expires_at = LEAST(grant_expires_at,
              clock_timestamp() + $3::integer * interval '1 second'),
            previous_refresh_hash = refresh_hash, refresh_hash = $4, refresh_nonce_hash = $5
        WHERE id = $1 AND grant_expires_at > clock_timestamp()
        RETURNING approved, ${deadlines}
      `, [id, hash(accessToken), accessLifetime, hash(refreshToken), nonceDigest]);
      if (!updated.rows[0]) return { error: 'invalid_grant' };
      issued = updated.rows[0];
    } else if (row.previous_refresh_hash !== digest || row.refresh_nonce_hash !== nonceDigest) {
      // A retry of the same operation recovers its result. A distinct reuse invalidates the grant.
      await client.query('DELETE FROM web_map_grant WHERE id = $1', [id]);
      return { error: 'invalid_grant' };
    }
    return { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer',
      expires_in: issued.expires_in, grant_expires_in: issued.grant_expires_in, publication_ids: issued.approved };
  });
}

export async function readWebMapToken(pool: Pool, resource: string, token: string, publicationId: string) {
  if (!isWebMapToken(token)) return undefined;
  const result = await pool.query<{ user_id: string }>(`
    SELECT user_id FROM web_map_grant
    WHERE resource = $2 AND $3 = ANY(approved) AND (grant_expires_at IS NULL OR grant_expires_at > now()) AND (
      (access_hash = $1 AND access_expires_at > now()) OR
      (previous_access_hash = $1 AND previous_access_expires_at > now())
    )
  `, [hash(token), resource, publicationId]);
  return result.rows[0]?.user_id;
}
