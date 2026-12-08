import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { accountPagePolicy, loginForm, page } from './account-pages.js';
import { mcpAuthorizationMetadata, mcpAuthorizePath, mcpBearerToken, mcpIdentityPath,
  mcpOpaqueSecretPattern, mcpProtectedResource, mcpReadScope, mcpRevokePath, mcpTokenPath } from './mcp-auth-contract.js';
import { createMcpClientMetadata, isMcpClientId } from './mcp-client-metadata.js';
import { issueMcpCode, mcpSecretHash, readMcpToken, redeemMcpCode, revokeMcpGrant, rotateMcpTokens } from './mcp-oauth-store.js';
import { escapeHtml } from './platform-landing.js';
import { prototypeExchangePath, prototypeGrant, type publicationPrototype } from './mcp-publication-prototype.js';

const field = (value: unknown) => typeof value === 'string' ? value : '';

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
  revocation: boolean;
  featuresRoot?: string;
  prototype?: ReturnType<typeof publicationPrototype>;
  readSession(req: Request): Promise<{ userId: string; sessionId: string } | undefined>;
  readablePublications(userId: string): Promise<string[]>;
}

export function mountMcpAuthorization(app: Express, pool: Pool, settings: AuthorizationSettings) {
  const { resource, secret } = settings;
  const { origin } = new URL(resource);
  const clients = createMcpClientMetadata();
  const mcpPage = (title: string, body: string, script = false) =>
    page(title, body, script, settings.featuresRoot, settings.registrationEnabled);
  const metadata = {
    issuer: origin,
    authorization_endpoint: origin + mcpAuthorizePath,
    token_endpoint: origin + mcpTokenPath,
    ...(settings.revocation && {
      revocation_endpoint: origin + mcpRevokePath,
      revocation_endpoint_auth_methods_supported: ['none'],
    }),
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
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
    try {
      if (!await clients.allowsRedirect(clientId, redirect)) {
        return res.status(400).send(mcpPage('Invalid OAuth client or callback', '<p>Start again in your MCP client.</p>'));
      }
    } catch {
      return res.status(503).send(mcpPage('MCP client metadata is unavailable', '<p>Start again in your MCP client later.</p>'));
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
    const session = await settings.readSession(req);
    if (req.method === 'GET' && !session) {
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
${settings.prototype ? '<p>You also authorize this client to obtain a short-lived token for reading publications through the HTTP API on this test server.</p>' : ''}
<form method="post" action="${mcpAuthorizePath}">${fields}
<button name="decision" value="allow">Authorize</button><button name="decision" value="deny">Deny</button></form>`));
    }
    if (!session || input.decision !== 'allow') return finish({ error: 'access_denied' });
    const code = await issueMcpCode(pool, session, { clientId, resource, redirect, challenge });
    return finish(code ? { code } : { error: 'access_denied' });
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
    if (settings.prototype && input?.grant_type === prototypeGrant) {
      const token = await settings.prototype.redeem(field(input.code), field(input.code_verifier),
        field(input.client_id), field(input.resource));
      if (!token) return error('invalid_grant');
      return res.set('Cache-Control', 'no-store').set('Pragma', 'no-cache').json(token);
    }
    if (input?.grant_type !== 'authorization_code' && input?.grant_type !== 'refresh_token') {
      return error('unsupported_grant_type');
    }
    if (input.resource !== resource) return error('invalid_target');
    const clientId = field(input.client_id);
    if (!isMcpClientId(clientId)) return error('invalid_client');
    if (input.scope !== undefined && input.scope !== mcpReadScope) return error('invalid_scope');
    const pair = input.grant_type === 'refresh_token'
      ? await refresh(input.refresh_token, clientId)
      : await exchange(input, clientId);
    if (!pair) return error('invalid_grant');
    if (input.grant_type === 'authorization_code') await settings.prototype?.recordConsent(pair.access_token);
    res.set('Pragma', 'no-cache').json({ ...pair, scope: mcpReadScope });
  });

  if (settings.prototype) app.post(prototypeExchangePath, express.json({ limit: '1kb' }), async (req, res) => {
    const token = mcpBearerToken(req.get('Authorization'));
    const offer = token && await settings.prototype!.begin(token, field(req.body?.challenge));
    if (!offer) return res.sendStatus(401);
    res.set('Cache-Control', 'no-store').json(offer);
  });

  async function refresh(token: unknown, clientId: string) {
    const value = field(token);
    return mcpOpaqueSecretPattern.test(value) ? rotateMcpTokens(pool, value, clientId, resource) : null;
  }

  async function exchange(input: Record<string, unknown>, clientId: string) {
    const code = field(input.code);
    const verifier = field(input.code_verifier);
    const redirect = field(input.redirect_uri);
    if (!mcpOpaqueSecretPattern.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !redirect) {
      return null;
    }
    return redeemMcpCode(pool, code, { clientId, resource, redirect, challenge: mcpSecretHash(verifier) });
  }

  if (settings.revocation) app.post(mcpRevokePath, form, async (req, res) => {
    const input = req.body;
    if (!req.is('application/x-www-form-urlencoded') || typeof input?.token !== 'string' || !input.token) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const clientId = field(input.client_id);
    if (!isMcpClientId(clientId)) return res.status(400).json({ error: 'invalid_client' });
    if (mcpOpaqueSecretPattern.test(input.token)) await revokeMcpGrant(pool, input.token, clientId, resource);
    res.status(200).end();
  });

  app.get(mcpIdentityPath, async (req, res) => {
    const token = mcpBearerToken(req.get('Authorization'));
    const identity = token && await readMcpToken(pool, resource, 'hash', mcpSecretHash(token));
    if (!identity) return res.sendStatus(401);
    const allowed = await settings.readablePublications(identity.userId);
    res.json({ clientId: identity.clientId, resource: identity.resource, expiresAt: identity.expiresAt,
      confirmation: createIdentity(secret, identity.id), allowed });
  });
}

export async function mcpIdentityUser(pool: Pool, resource: string, secret: string, confirmation: string) {
  const id = verifyIdentity(secret, confirmation);
  return id ? (await readMcpToken(pool, resource, 'id', id))?.userId : undefined;
}
