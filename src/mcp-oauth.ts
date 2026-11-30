import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { accountPagePolicy, loginForm, page } from './account-pages.js';
import { mcpAuthorizationMetadata, mcpAuthorizePath, mcpBearerToken, mcpIdentityPath, mcpLocalClient,
  mcpOpaqueSecretPattern, mcpProtectedResource, mcpReadScope, mcpTokenPath } from './mcp-auth-contract.js';
import { escapeHtml } from './platform-landing.js';

const tokenLifetime = 15 * 60;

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
    CREATE TABLE IF NOT EXISTS mcp_oauth_access (
      id uuid PRIMARY KEY,
      hash text NOT NULL UNIQUE,
      user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      client_id text NOT NULL,
      resource text NOT NULL,
      expires_at timestamptz NOT NULL
    );
    CREATE INDEX IF NOT EXISTS mcp_oauth_code_expiry ON mcp_oauth_code(expires_at);
    CREATE INDEX IF NOT EXISTS mcp_oauth_access_expiry ON mcp_oauth_access(expires_at);
  `);
}

const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
const opaqueSecret = () => randomBytes(32).toString('base64url');
const field = (value: unknown) => typeof value === 'string' ? value : '';

function loopbackRedirect(uri: string) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/callback$/.test(uri)) return false;
  return URL.canParse(uri) && Number(new URL(uri).port || 80) > 1023;
}

function createIdentity(secret: string, id: string) {
  const payload = `${id}.${Date.now() + 30_000}`;
  return `${payload}.${identitySignature(secret, payload).toString('base64url')}`;
}

function identitySignature(secret: string, payload: string) {
  return createHmac('sha256', secret).update(`gis/mcp-read/v1/${payload}`).digest();
}

function verifyIdentity(secret: string, identity: string) {
  const match = /^([a-f0-9-]{36})\.([0-9]{13})\.([A-Za-z0-9_-]{43})$/.exec(identity);
  if (!match || Number(match[2]) <= Date.now()) return null;
  const [, id, expiry, signature] = match;
  const expected = identitySignature(secret, `${id}.${expiry}`);
  return timingSafeEqual(expected, Buffer.from(signature!, 'base64url')) ? id! : null;
}

interface TokenIdentity {
  id: string;
  userId: string;
  clientId: string;
  resource: string;
  expiresAt: number;
}

async function readToken(pool: Pool, resource: string, column: 'id' | 'hash', value: string) {
  const { rows: [token] } = await pool.query<TokenIdentity>(`
    SELECT t.id, t.user_id AS "userId", t.client_id AS "clientId", t.resource,
      extract(epoch FROM t.expires_at)::double precision AS "expiresAt"
    FROM mcp_oauth_access AS t JOIN "user" AS u ON u.id = t.user_id
    WHERE t.${column} = $1 AND t.resource = $2 AND t.expires_at > clock_timestamp()
      AND u.active AND u."emailVerified"
  `, [value, resource]);
  return token;
}

function authorizationRedirect(redirectUri: string, origin: string, state: string, result: Record<string, string>) {
  const redirect = new URL(redirectUri);
  for (const [name, value] of Object.entries({ ...result, iss: origin, ...(state && { state }) })) {
    redirect.searchParams.set(name, value);
  }
  return redirect.href;
}

interface AuthorizationSettings {
  resource: string;
  secret: string;
  registrationEnabled: boolean;
  featuresRoot?: string;
  readSessionUser(req: Request): Promise<string | undefined>;
  readablePublications(userId: string): Promise<string[]>;
}

export function mountMcpAuthorization(app: Express, pool: Pool, settings: AuthorizationSettings) {
  const { resource, secret } = settings;
  const { origin } = new URL(resource);
  const mcpPage = (title: string, body: string, script = false) =>
    page(title, body, script, settings.featuresRoot, settings.registrationEnabled);
  const metadata = {
    issuer: origin,
    authorization_endpoint: origin + mcpAuthorizePath,
    token_endpoint: origin + mcpTokenPath,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    scopes_supported: [mcpReadScope],
  };
  app.get(mcpAuthorizationMetadata, (_req, res) => res.json(metadata));
  app.get(mcpProtectedResource, (_req, res) => res.json({
    resource, authorization_servers: [origin], scopes_supported: [mcpReadScope], bearer_methods_supported: ['header'],
  }));

  const form = express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 16 });
  async function authorize(req: Request, res: Response) {
    const input = req.method === 'POST' ? req.body : req.query;
    const clientId = field(input?.client_id);
    const redirect = field(input?.redirect_uri);
    if (clientId !== mcpLocalClient || !loopbackRedirect(redirect)) {
      return res.status(400).send(mcpPage('Invalid OAuth client or callback', '<p>Start again in your MCP client.</p>'));
    }
    const state = field(input?.state);
    const finish = (result: Record<string, string>) => res.redirect(303, authorizationRedirect(redirect, origin, state, result));
    const challenge = field(input?.code_challenge);
    if (state.length > 512 || (input?.state !== undefined && typeof input.state !== 'string')) {
      return res.status(400).send(mcpPage('Invalid OAuth state', '<p>Start again in your MCP client.</p>'));
    }
    if (input?.response_type !== 'code') return finish({ error: 'unsupported_response_type' });
    if (input.resource !== resource) return finish({ error: 'invalid_target' });
    if (input.scope !== undefined && input.scope !== mcpReadScope) return finish({ error: 'invalid_scope' });
    if (input.code_challenge_method !== 'S256' || !mcpOpaqueSecretPattern.test(challenge)) return finish({ error: 'invalid_request' });
    const params = { client_id: clientId, redirect_uri: redirect, response_type: 'code', resource,
      code_challenge_method: 'S256', code_challenge: challenge, scope: mcpReadScope, state };
    const userId = await settings.readSessionUser(req);
    if (req.method === 'GET' && !userId) {
      const next = mcpAuthorizePath + '?' + new URLSearchParams(params);
      return res.send(mcpPage('Sign in to authorize MCP', loginForm(next) + (settings.registrationEnabled
        ? '<p><a href="/account/register" target="_blank" rel="noopener">Register in a new tab</a>, verify your email and return here to sign in.</p>'
        : ''), true));
    }
    if (req.method === 'GET') {
      const fields = Object.entries(params).map(([name, value]) =>
        `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`).join('');
      // Browsers apply form-action to redirects from a submitted form.
      res.set('Content-Security-Policy', accountPagePolicy(new URL(redirect).origin));
      // Keep Origin on the same-origin form POST. The callback gets no Referer.
      res.set('Referrer-Policy', 'same-origin');
      return res.send(mcpPage('Authorize GIS Platform MCP',
        `<p>Your MCP client can read publications available to your account.</p>
<form method="post" action="${mcpAuthorizePath}">${fields}
<button name="decision" value="allow">Authorize</button><button name="decision" value="deny">Deny</button></form>`));
    }
    if (!userId || input.decision !== 'allow') return finish({ error: 'access_denied' });
    const code = opaqueSecret();
    await pool.query('DELETE FROM mcp_oauth_code WHERE expires_at <= clock_timestamp()');
    await pool.query(`INSERT INTO mcp_oauth_code (hash, user_id, client_id, resource, redirect_uri, challenge, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + interval '5 minutes')`,
    [digest(code), userId, clientId, resource, redirect, challenge]);
    return finish({ code });
  }
  app.get(mcpAuthorizePath, authorize);
  app.post(mcpAuthorizePath, (req, res, next) => {
    if (req.get('Origin') !== origin) return res.sendStatus(403);
    next();
  }, form, authorize);
  app.post(mcpTokenPath, form, async (req, res) => {
    const input = req.body;
    const error = (name: string) => res.status(400).json({ error: name });
    if (!req.is('application/x-www-form-urlencoded')) return error('invalid_request');
    if (input?.grant_type !== 'authorization_code') return error('unsupported_grant_type');
    if (input.resource !== resource) return error('invalid_target');
    if (input.client_id !== mcpLocalClient) return error('invalid_client');
    const code = field(input.code);
    const verifier = field(input.code_verifier);
    const redirect = field(input.redirect_uri);
    if (!mcpOpaqueSecretPattern.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !loopbackRedirect(redirect)) {
      return error('invalid_grant');
    }
    const token = opaqueSecret();
    await pool.query('DELETE FROM mcp_oauth_access WHERE expires_at <= clock_timestamp()');
    const issued = await pool.query(`
      WITH redeemed AS (
        DELETE FROM mcp_oauth_code AS c USING "user" AS u
        WHERE c.hash = $1 AND c.client_id = $2 AND c.resource = $3 AND c.redirect_uri = $4 AND c.challenge = $5
          AND c.expires_at > clock_timestamp() AND u.id = c.user_id AND u.active AND u."emailVerified"
        RETURNING c.user_id, c.client_id, c.resource
      )
      INSERT INTO mcp_oauth_access (id, hash, user_id, client_id, resource, expires_at)
      SELECT $6, $7, user_id, client_id, resource, clock_timestamp() + $8 * interval '1 second' FROM redeemed
    `, [digest(code), mcpLocalClient, resource, redirect, digest(verifier), randomUUID(), digest(token), tokenLifetime]);
    if (!issued.rowCount) return error('invalid_grant');
    res.set('Pragma', 'no-cache').json({ access_token: token, token_type: 'Bearer', expires_in: tokenLifetime, scope: mcpReadScope });
  });
  app.get(mcpIdentityPath, async (req, res) => {
    const token = mcpBearerToken(req.get('Authorization'));
    const identity = token && await readToken(pool, resource, 'hash', digest(token));
    if (!identity) return res.sendStatus(401);
    const allowed = await settings.readablePublications(identity.userId);
    res.json({ clientId: identity.clientId, resource: identity.resource, expiresAt: identity.expiresAt,
      confirmation: createIdentity(secret, identity.id), allowed });
  });
}

export async function mcpIdentityUser(pool: Pool, resource: string, secret: string, confirmation: string) {
  const id = verifyIdentity(secret, confirmation);
  return id ? (await readToken(pool, resource, 'id', id))?.userId : undefined;
}
