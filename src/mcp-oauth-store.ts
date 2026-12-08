import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { publicationApiTokenPrefix } from './mcp-auth-contract.js';

const accessLifetime = 15 * 60;
const publicationAccessLifetime = 2 * 60;
export const mcpSecretHash = (value: string) => createHash('sha256').update(value).digest('base64url');
const secret = () => randomBytes(32).toString('base64url');

export async function prepareMcpAuthorization(pool: Pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mcp_oauth_code (
      hash text PRIMARY KEY,
      user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      client_id text NOT NULL,
      resource text NOT NULL,
      redirect_uri text NOT NULL,
      challenge text NOT NULL,
      expires_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_grant (
      id uuid PRIMARY KEY,
      user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      client_id text NOT NULL,
      resource text NOT NULL,
      authorized_at timestamptz NOT NULL,
      refresh_until timestamptz NOT NULL
    );
    ALTER TABLE mcp_oauth_code ADD COLUMN IF NOT EXISTS publication_consent boolean NOT NULL DEFAULT false;
    ALTER TABLE mcp_oauth_grant ADD COLUMN IF NOT EXISTS publication_consent boolean NOT NULL DEFAULT false;
    CREATE TABLE IF NOT EXISTS mcp_oauth_publication_code (
      hash text PRIMARY KEY,
      grant_id uuid NOT NULL REFERENCES mcp_oauth_grant(id) ON DELETE CASCADE,
      challenge text NOT NULL,
      expires_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_publication_access (
      hash text PRIMARY KEY,
      grant_id uuid NOT NULL REFERENCES mcp_oauth_grant(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL
    );
    CREATE INDEX IF NOT EXISTS mcp_oauth_publication_code_grant ON mcp_oauth_publication_code(grant_id, expires_at);
    CREATE INDEX IF NOT EXISTS mcp_oauth_publication_access_grant ON mcp_oauth_publication_access(grant_id, expires_at);
    CREATE TABLE IF NOT EXISTS mcp_oauth_refresh (
      hash text PRIMARY KEY,
      grant_id uuid NOT NULL REFERENCES mcp_oauth_grant(id) ON DELETE CASCADE,
      spent boolean NOT NULL DEFAULT false
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_access (
      id uuid PRIMARY KEY,
      hash text NOT NULL UNIQUE,
      user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      client_id text NOT NULL,
      resource text NOT NULL,
      expires_at timestamptz NOT NULL
    );
    ALTER TABLE mcp_oauth_access ADD COLUMN IF NOT EXISTS grant_id uuid REFERENCES mcp_oauth_grant(id) ON DELETE CASCADE;
    CREATE UNIQUE INDEX IF NOT EXISTS mcp_oauth_current_access ON mcp_oauth_access(grant_id);
    CREATE INDEX IF NOT EXISTS mcp_oauth_refresh_grant ON mcp_oauth_refresh(grant_id);
    CREATE INDEX IF NOT EXISTS mcp_oauth_grant_owner ON mcp_oauth_grant(user_id);
    CREATE INDEX IF NOT EXISTS mcp_oauth_code_owner ON mcp_oauth_code(user_id);
    CREATE INDEX IF NOT EXISTS mcp_oauth_access_owner ON mcp_oauth_access(user_id);
    CREATE INDEX IF NOT EXISTS mcp_oauth_code_expiry ON mcp_oauth_code(expires_at);
    CREATE INDEX IF NOT EXISTS mcp_oauth_access_expiry ON mcp_oauth_access(expires_at);

    CREATE OR REPLACE FUNCTION gis_invalidate_mcp_oauth(subject text) RETURNS void
    LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM id FROM "user" WHERE id = subject FOR UPDATE;
      DELETE FROM mcp_oauth_code WHERE user_id = subject;
      DELETE FROM mcp_oauth_grant WHERE user_id = subject;
      DELETE FROM mcp_oauth_access WHERE user_id = subject;
    END;
    $$;
    CREATE OR REPLACE FUNCTION gis_invalidate_mcp_on_password_change() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM gis_invalidate_mcp_oauth(NEW."userId");
      RETURN NEW;
    END;
    $$;
    CREATE OR REPLACE FUNCTION gis_invalidate_mcp_on_block() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM gis_invalidate_mcp_oauth(NEW.id);
      RETURN NEW;
    END;
    $$;
    CREATE OR REPLACE TRIGGER gis_mcp_password_change AFTER UPDATE OF password ON account
      FOR EACH ROW WHEN (NEW."providerId" = 'credential' AND OLD.password IS DISTINCT FROM NEW.password)
      EXECUTE FUNCTION gis_invalidate_mcp_on_password_change();
    CREATE OR REPLACE TRIGGER gis_mcp_user_block AFTER UPDATE OF active ON "user"
      FOR EACH ROW WHEN (OLD.active AND NOT NEW.active)
      EXECUTE FUNCTION gis_invalidate_mcp_on_block();
  `);
}

async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  let discard: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = new Error('Could not roll back the OAuth transaction.');
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

async function lockActiveUser(client: PoolClient, userId: string) {
  const user = await client.query('SELECT id FROM "user" WHERE id = $1 AND active AND "emailVerified" FOR UPDATE', [userId]);
  return user.rowCount === 1;
}

interface AuthorizationCode {
  clientId: string;
  resource: string;
  redirect: string;
  challenge: string;
}

export async function issueMcpCode(pool: Pool, session: { userId: string; sessionId: string }, code: AuthorizationCode,
  publicationConsent: boolean) {
  return transaction(pool, async (client) => {
    if (!await lockActiveUser(client, session.userId)) return null;
    const value = secret();
    const stored = await client.query(`
      INSERT INTO mcp_oauth_code (hash, user_id, client_id, resource, redirect_uri, challenge, expires_at, publication_consent)
      SELECT $1, $2, $3, $4, $5, $6, clock_timestamp() + interval '5 minutes', $8
      FROM session WHERE id = $7 AND "userId" = $2 AND "expiresAt" > clock_timestamp()
    `, [mcpSecretHash(value), session.userId, code.clientId, code.resource, code.redirect, code.challenge, session.sessionId,
      publicationConsent]);
    if (!stored.rowCount) return null;
    await pruneMcpCredentials(client, session.userId);
    return value;
  });
}

async function pruneMcpCredentials(client: PoolClient, userId: string) {
  // Bound work on interactive sign-in. Keep spent refresh hashes while the grant can still authorize reads or refresh.
  await client.query(`
    DELETE FROM mcp_oauth_code WHERE hash IN (
      SELECT hash FROM mcp_oauth_code WHERE user_id = $1 AND expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 64
    )
  `, [userId]);
  await client.query(`
    DELETE FROM mcp_oauth_grant WHERE id IN (
      SELECT g.id FROM mcp_oauth_grant g WHERE g.user_id = $1 AND g.refresh_until <= clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM mcp_oauth_access a WHERE a.grant_id = g.id AND a.expires_at > clock_timestamp())
      ORDER BY g.refresh_until LIMIT 64
    )
  `, [userId]);
  await client.query(`
    DELETE FROM mcp_oauth_access WHERE id IN (
      SELECT id FROM mcp_oauth_access WHERE user_id = $1 AND grant_id IS NULL AND expires_at <= clock_timestamp()
      ORDER BY expires_at LIMIT 64
    )
  `, [userId]);
}

interface Grant {
  id: string;
  userId: string;
  clientId: string;
  resource: string;
}

async function issuePair(client: PoolClient, grant: Grant) {
  const accessToken = secret();
  const refreshToken = secret();
  await client.query(`
    INSERT INTO mcp_oauth_access (id, hash, user_id, client_id, resource, expires_at, grant_id)
    VALUES ($1, $2, $3, $4, $5, clock_timestamp() + $6 * interval '1 second', $7)
  `, [randomUUID(), mcpSecretHash(accessToken), grant.userId, grant.clientId, grant.resource, accessLifetime, grant.id]);
  await client.query('INSERT INTO mcp_oauth_refresh (hash, grant_id) VALUES ($1, $2)', [mcpSecretHash(refreshToken), grant.id]);
  return { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: accessLifetime };
}

export async function redeemMcpCode(pool: Pool, value: string, code: AuthorizationCode) {
  const hash = mcpSecretHash(value);
  return transaction(pool, async (client) => {
    const { rows: [owner] } = await client.query<{ user_id: string }>('SELECT user_id FROM mcp_oauth_code WHERE hash = $1', [hash]);
    if (!owner || !await lockActiveUser(client, owner.user_id)) return null;
    const { rows: [grant] } = await client.query<Grant>(`
      WITH redeemed AS (
        DELETE FROM mcp_oauth_code
        WHERE hash = $1 AND client_id = $2 AND resource = $3 AND redirect_uri = $4 AND challenge = $5
          AND expires_at > clock_timestamp()
        RETURNING user_id, client_id, resource, publication_consent, expires_at - interval '5 minutes' AS authorized_at
      )
      INSERT INTO mcp_oauth_grant (id, user_id, client_id, resource, authorized_at, refresh_until, publication_consent)
      SELECT $6, user_id, client_id, resource, authorized_at,
        LEAST(authorized_at + interval '2160 hours', clock_timestamp() + interval '720 hours'), publication_consent FROM redeemed
      RETURNING id, user_id AS "userId", client_id AS "clientId", resource
    `, [hash, code.clientId, code.resource, code.redirect, code.challenge, randomUUID()]);
    return grant ? issuePair(client, grant) : null;
  });
}

export async function rotateMcpTokens(pool: Pool, refreshToken: string, clientId: string, resource: string) {
  const hash = mcpSecretHash(refreshToken);
  return transaction(pool, async (client) => {
    const { rows: [owner] } = await client.query<{ user_id: string }>(`
      SELECT g.user_id FROM mcp_oauth_refresh r JOIN mcp_oauth_grant g ON g.id = r.grant_id
      WHERE r.hash = $1 AND g.client_id = $2 AND g.resource = $3
    `, [hash, clientId, resource]);
    if (!owner || !await lockActiveUser(client, owner.user_id)) return null;
    const { rows: [grant] } = await client.query<Grant & { spent: boolean }>(`
      SELECT g.id, g.user_id AS "userId", g.client_id AS "clientId", g.resource, r.spent
      FROM mcp_oauth_refresh r JOIN mcp_oauth_grant g ON g.id = r.grant_id WHERE r.hash = $1 FOR UPDATE OF g
    `, [hash]);
    if (!grant) return null;
    if (grant.spent) {
      await client.query('DELETE FROM mcp_oauth_grant WHERE id = $1', [grant.id]);
      return null;
    }
    const renewed = await client.query(`
      UPDATE mcp_oauth_grant SET refresh_until = LEAST(authorized_at + interval '2160 hours', clock_timestamp() + interval '720 hours')
      WHERE id = $1 AND LEAST(authorized_at + interval '2160 hours', refresh_until) > clock_timestamp()
    `, [grant.id]);
    if (!renewed.rowCount) return null;
    await client.query('UPDATE mcp_oauth_refresh SET spent = true WHERE hash = $1', [hash]);
    await client.query('DELETE FROM mcp_oauth_access WHERE grant_id = $1', [grant.id]);
    return issuePair(client, grant);
  });
}

export async function revokeMcpGrant(pool: Pool, token: string, clientId: string, resource: string) {
  const hash = mcpSecretHash(token);
  await transaction(pool, async (client) => {
    const { rows: [owner] } = await client.query<{ user_id: string; id: string | null }>(`
      SELECT g.user_id, g.id FROM mcp_oauth_refresh r JOIN mcp_oauth_grant g ON g.id = r.grant_id
      WHERE r.hash = $1 AND g.client_id = $2 AND g.resource = $3
      UNION ALL
      SELECT user_id, grant_id FROM mcp_oauth_access WHERE hash = $1 AND client_id = $2 AND resource = $3
      UNION ALL
      SELECT g.user_id, g.id FROM mcp_oauth_publication_access a JOIN mcp_oauth_grant g ON g.id = a.grant_id
      WHERE a.hash = $1 AND g.client_id = $2 AND g.resource = $3
    `, [hash, clientId, resource]);
    if (!owner) return;
    // The same user lock orders rotation, explicit revocation and account changes.
    await client.query('SELECT id FROM "user" WHERE id = $1 FOR UPDATE', [owner.user_id]);
    if (owner.id) await client.query('DELETE FROM mcp_oauth_grant WHERE id = $1', [owner.id]);
    else await client.query('DELETE FROM mcp_oauth_access WHERE hash = $1 AND grant_id IS NULL', [hash]);
  });
}

export async function issuePublicationExchange(pool: Pool, mcpResource: string, token: string, challenge: string) {
  const hash = mcpSecretHash(token);
  return transaction(pool, async (client) => {
    const { rows: [owner] } = await client.query<{ user_id: string }>(`
      SELECT user_id FROM mcp_oauth_access WHERE hash = $1 AND resource = $2
    `, [hash, mcpResource]);
    if (!owner || !await lockActiveUser(client, owner.user_id)) return null;
    // Rotation and revocation also take the user lock. Recheck the bearer after acquiring it.
    const { rows: [access] } = await client.query<{ id: string | null; clientId: string; publicationConsent: boolean }>(`
      SELECT g.id, a.client_id AS "clientId", COALESCE(g.publication_consent, false) AS "publicationConsent"
      FROM mcp_oauth_access a LEFT JOIN mcp_oauth_grant g ON g.id = a.grant_id AND g.refresh_until > clock_timestamp()
      WHERE a.hash = $1 AND a.resource = $2 AND a.expires_at > clock_timestamp()
    `, [hash, mcpResource]);
    if (!access) return null;
    if (!access.id || !access.publicationConsent) return { status: 'publication_consent_required' } as const;
    const code = secret();
    await client.query(`
      DELETE FROM mcp_oauth_publication_code WHERE hash IN (
        SELECT hash FROM mcp_oauth_publication_code WHERE grant_id = $1 ORDER BY expires_at DESC OFFSET 15
      ) OR (grant_id = $1 AND expires_at <= clock_timestamp())
    `, [access.id]);
    await client.query(`
      INSERT INTO mcp_oauth_publication_code (hash, grant_id, challenge, expires_at)
      VALUES ($1, $2, $3, clock_timestamp() + interval '2 minutes')
    `, [mcpSecretHash(code), access.id, challenge]);
    return { status: 'publication_exchange_ready', code, client_id: access.clientId } as const;
  });
}

export async function redeemPublicationExchange(pool: Pool, mcpResource: string, clientId: string, code: string, challenge: string) {
  const hash = mcpSecretHash(code);
  return transaction(pool, async (client) => {
    const { rows: [owner] } = await client.query<{ user_id: string }>(`
      SELECT g.user_id FROM mcp_oauth_publication_code c JOIN mcp_oauth_grant g ON g.id = c.grant_id
      WHERE c.hash = $1 AND c.challenge = $2 AND g.client_id = $3 AND g.resource = $4
    `, [hash, challenge, clientId, mcpResource]);
    if (!owner || !await lockActiveUser(client, owner.user_id)) return null;
    const { rows: [redeemed] } = await client.query<{ grant_id: string }>(`
      DELETE FROM mcp_oauth_publication_code c USING mcp_oauth_grant g
      WHERE c.hash = $1 AND c.challenge = $2 AND c.grant_id = g.id AND g.client_id = $3 AND g.resource = $4
        AND c.expires_at > clock_timestamp() AND g.publication_consent
        AND g.refresh_until > clock_timestamp() RETURNING c.grant_id
    `, [hash, challenge, clientId, mcpResource]);
    if (!redeemed) return null;
    await client.query(`
      DELETE FROM mcp_oauth_publication_access WHERE hash IN (
        SELECT hash FROM mcp_oauth_publication_access WHERE grant_id = $1 ORDER BY expires_at DESC OFFSET 15
      ) OR (grant_id = $1 AND expires_at <= clock_timestamp())
    `, [redeemed.grant_id]);
    const accessToken = publicationApiTokenPrefix + secret();
    const { rows: [issued] } = await client.query<{ lifetime: number }>(`
      INSERT INTO mcp_oauth_publication_access (hash, grant_id, expires_at)
      SELECT $1, id, LEAST(refresh_until, clock_timestamp() + $3 * interval '1 second')
      FROM mcp_oauth_grant WHERE id = $2
      RETURNING GREATEST(0, FLOOR(EXTRACT(epoch FROM expires_at - statement_timestamp())))::integer AS lifetime
    `, [mcpSecretHash(accessToken), redeemed.grant_id, publicationAccessLifetime]);
    return issued ? { access_token: accessToken, token_type: 'Bearer', expires_in: issued.lifetime } : null;
  });
}

export async function readPublicationApiUser(pool: Pool, mcpResource: string, token: string) {
  const { rows: [owner] } = await pool.query<{ user_id: string }>(`
    SELECT g.user_id FROM mcp_oauth_publication_access a JOIN mcp_oauth_grant g ON g.id = a.grant_id
    JOIN "user" AS u ON u.id = g.user_id
    WHERE a.hash = $1 AND g.resource = $2 AND g.publication_consent AND g.refresh_until > clock_timestamp()
      AND a.expires_at > clock_timestamp() AND u.active AND u."emailVerified"
  `, [mcpSecretHash(token), mcpResource]);
  return owner?.user_id;
}

interface TokenIdentity extends Grant {
  expiresAt: number;
}

export async function readMcpToken(pool: Pool, resource: string, column: 'id' | 'hash', value: string) {
  const { rows: [token] } = await pool.query<TokenIdentity>(`
    SELECT t.id, t.user_id AS "userId", t.client_id AS "clientId", t.resource,
      extract(epoch FROM t.expires_at)::double precision AS "expiresAt"
    FROM mcp_oauth_access AS t JOIN "user" AS u ON u.id = t.user_id
    WHERE t.${column} = $1 AND t.resource = $2 AND t.expires_at > clock_timestamp()
      AND u.active AND u."emailVerified"
  `, [value, resource]);
  return token;
}
