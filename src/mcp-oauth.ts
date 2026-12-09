import express, { type Express, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { accountPagePolicy, loginForm, page as mcpPage } from './account-pages.js';
import { isPublicationApiToken, mcpAuthorizationMetadata, mcpAuthorizePath, mcpBearerToken, mcpClientRegistrationPath, mcpIdentityPath,
  mcpOpaqueSecretPattern, mcpProtectedResource, mcpReadScope, mcpRevokePath, mcpTokenPath, publicationApiGrant,
  publicationApiPath, publicationApiScope, publicationExchangePath } from './mcp-auth-contract.js';
import { createMcpClientMetadata, isMcpClientId, mcpCallbackKey } from './mcp-client-metadata.js';
import { mcpClientRegistrations } from './mcp-client-registration.js';
import { issueMcpCode, issuePublicationExchange, mcpSecretHash, readMcpToken, redeemMcpCode, redeemPublicationExchange,
  revokeMcpGrant, rotateMcpTokens } from './mcp-oauth-store.js';
import { escapeHtml } from './platform-navigation.js';

const field = (value: unknown) => typeof value === 'string' ? value : '';
const registrationSchema = z.object({
  client_name: z.string().trim().min(1).max(128).optional(),
  redirect_uris: z.array(z.string().max(1024)).min(1).max(4),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).max(2)
    .refine(types => types.includes('authorization_code')).default(['authorization_code']),
  response_types: z.tuple([z.literal('code')]).default(['code']),
  token_endpoint_auth_method: z.literal('none').default('none'),
});

function authorizationRedirect(redirectUri: string, origin: string, state: string, result: Record<string, string>) {
  const response = new URLSearchParams({ ...result, iss: origin, ...(state && { state }) });
  const separator = redirectUri.includes('?') ? '&' : '?';
  return redirectUri + separator + response;
}

interface AuthorizationSettings {
  resource: string;
  registrationEnabled: boolean;
  revocation: boolean;
  clientRegistration?: boolean;
  clientRegistrationKey?: string;
  readSession(req: Request): Promise<{ userId: string; sessionId: string } | undefined>;
  readablePublications(userId: string): Promise<string[]>;
}

export function mountMcpAuthorization(app: Express, pool: Pool, settings: AuthorizationSettings) {
  const { resource } = settings;
  const { origin } = new URL(resource);
  const publicationResource = origin + publicationApiPath;
  const clients = createMcpClientMetadata();
  const registrations = settings.clientRegistrationKey && mcpClientRegistrations(settings.clientRegistrationKey, resource);
  const canRegister = settings.clientRegistration && Boolean(registrations);
  const metadata = {
    issuer: origin,
    authorization_endpoint: origin + mcpAuthorizePath,
    token_endpoint: origin + mcpTokenPath,
    ...(canRegister && { registration_endpoint: origin + mcpClientRegistrationPath }),
    ...(settings.revocation && {
      revocation_endpoint: origin + mcpRevokePath,
      revocation_endpoint_auth_methods_supported: ['none'],
    }),
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token', publicationApiGrant],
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

  if (canRegister && registrations) {
    const registrationJson = express.json({ limit: '8kb' });
    app.post(mcpClientRegistrationPath, (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      registrationJson(req, res, (error?: { status?: number }) => {
        if (error) return res.status(error.status === 413 ? 413 : 400).json({ error: 'invalid_client_metadata' });
        next();
      });
    }, (req, res) => {
      const parsed = registrationSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'invalid_client_metadata' });
      const redirects = parsed.data.redirect_uris.map(mcpCallbackKey).filter(uri => uri !== undefined);
      if (redirects.length !== parsed.data.redirect_uris.length) return res.status(400).json({ error: 'invalid_redirect_uri' });
      const clientId = registrations.issue(redirects, parsed.data.grant_types.includes('refresh_token'));
      if (!clientId) return res.status(400).json({ error: 'invalid_client_metadata' });
      res.status(201).json({ client_id: clientId, ...parsed.data });
    });
  }

  const form = express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 16 });
  async function authorize(req: Request, res: Response) {
    const input = req.method === 'POST' ? req.body : req.query;
    const clientId = field(input?.client_id);
    const redirect = field(input?.redirect_uri);
    try {
      const registration = registrations ? registrations.read(clientId) : undefined;
      const callback = registration && mcpCallbackKey(redirect);
      const allowed = registration ? !!callback && registration.redirectUris.includes(callback) : await clients.allowsRedirect(clientId, redirect);
      if (!allowed) {
        return res.status(400).send(mcpPage('Invalid OAuth client or callback', '<p>Start again in your MCP client.</p>'));
      }
    } catch {
      return res.status(503).send(mcpPage('MCP client metadata is unavailable', '<p>Start again in your MCP client later.</p>'));
    }
    const state = field(input?.state);
    const finish = (result: Record<string, string>) => res.redirect(303, authorizationRedirect(redirect, origin, state, result));
    const callback = new URL(redirect);
    const invalidRequest = (error: string) => callback.protocol === 'https:'
      ? res.status(400).send(mcpPage('Invalid OAuth request', '<p>Start again in your MCP client.</p>'))
      : finish({ error });
    const challenge = field(input?.code_challenge);
    if (state.length > 512 || (input?.state !== undefined && typeof input.state !== 'string')) {
      return res.status(400).send(mcpPage('Invalid OAuth state', '<p>Start again in your MCP client.</p>'));
    }
    if (input?.response_type !== 'code') return invalidRequest('unsupported_response_type');
    if (input.resource !== resource) return invalidRequest('invalid_target');
    if (input.scope !== undefined && input.scope !== mcpReadScope) return invalidRequest('invalid_scope');
    if (input.code_challenge_method !== 'S256' || !mcpOpaqueSecretPattern.test(challenge)) {
      return invalidRequest('invalid_request');
    }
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
      res.set('Content-Security-Policy', accountPagePolicy(callback.origin));
      // Keep Origin on the same-origin form POST. The callback gets no Referer.
      res.set('Referrer-Policy', 'same-origin');
      return res.send(mcpPage('Authorize GIS Platform MCP',
        `<p>Your MCP client can browse the catalog and read publications currently available to your account,
including publications you gain access to later. You can also allow it to read through the publication HTTP API.</p>
<p>After authorization you will return to <code>${escapeHtml(callback.origin)}</code>.</p>
<form method="post" action="${mcpAuthorizePath}">${fields}
<button name="decision" value="allow_publications">Authorize catalog and HTTP API</button>
<button name="decision" value="allow">Authorize MCP only</button><button name="decision" value="deny">Deny</button></form>`));
    }
    const publicationConsent = input?.decision === 'allow_publications';
    if (!session) return invalidRequest('access_denied');
    if (input?.decision !== 'allow' && !publicationConsent) return finish({ error: 'access_denied' });
    const code = await issueMcpCode(pool, session, { clientId, resource, redirect, challenge }, publicationConsent);
    return finish(code ? { code } : { error: 'access_denied' });
  }
  app.get(mcpAuthorizePath, authorize);
  app.post(mcpAuthorizePath, (req, res, next) => {
    if (req.get('Origin') !== origin) return res.sendStatus(403);
    next();
  }, form, authorize);
  app.post(publicationExchangePath, express.json({ limit: '1kb' }), async (req, res) => {
    const token = mcpBearerToken(req.get('Authorization'));
    const challenge = field(req.body?.challenge);
    if (!token || !mcpOpaqueSecretPattern.test(challenge)) return res.sendStatus(token ? 400 : 401);
    const result = await issuePublicationExchange(pool, resource, token, challenge);
    if (!result) return res.sendStatus(401);
    res.set('Cache-Control', 'no-store').json(result.status === 'publication_exchange_ready'
      ? { ...result, resource: publicationResource, token_endpoint: origin + mcpTokenPath }
      : result);
  });
  app.post(mcpTokenPath, form, async (req, res) => {
    const input = req.body;
    const error = (name: string) => res.status(400).json({ error: name });
    if (!req.is('application/x-www-form-urlencoded')) return error('invalid_request');
    if (input?.grant_type !== 'authorization_code' && input?.grant_type !== 'refresh_token' &&
        input?.grant_type !== publicationApiGrant) {
      return error('unsupported_grant_type');
    }
    const publication = input.grant_type === publicationApiGrant;
    if (input.resource !== (publication ? publicationResource : resource)) return error('invalid_target');
    const clientId = field(input.client_id);
    const registration = registrations ? registrations.read(clientId) : undefined;
    if (!registration && !isMcpClientId(clientId)) return error('invalid_client');
    if (req.get('Authorization') || input.client_secret !== undefined || input.client_assertion !== undefined) {
      return error('invalid_client');
    }
    if (registration?.refresh === false && input.grant_type === 'refresh_token') return error('unauthorized_client');
    const scope = publication ? publicationApiScope : mcpReadScope;
    if (input.scope !== undefined && input.scope !== scope) return error('invalid_scope');
    const pair = publication ? await exchangePublication(input, clientId) :
      input.grant_type === 'refresh_token' ? await refresh(input.refresh_token, clientId) : await exchange(input, clientId);
    if (!pair) return error('invalid_grant');
    const tokens = registration?.refresh === false ? { ...pair, refresh_token: undefined } : pair;
    res.set('Cache-Control', 'no-store').set('Pragma', 'no-cache').json({ ...tokens, scope });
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

  async function exchangePublication(input: Record<string, unknown>, clientId: string) {
    const code = field(input.code);
    const verifier = field(input.code_verifier);
    if (!mcpOpaqueSecretPattern.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return null;
    return redeemPublicationExchange(pool, resource, clientId, code, mcpSecretHash(verifier));
  }

  if (settings.revocation) app.post(mcpRevokePath, form, async (req, res) => {
    const input = req.body;
    if (!req.is('application/x-www-form-urlencoded') || typeof input?.token !== 'string' || !input.token) {
      return res.status(400).json({ error: 'invalid_request' });
    }
    const clientId = field(input.client_id);
    if (!isMcpClientId(clientId) && !(registrations && registrations.read(clientId))) {
      return res.status(400).json({ error: 'invalid_client' });
    }
    if (mcpOpaqueSecretPattern.test(input.token) || isPublicationApiToken(input.token)) {
      await revokeMcpGrant(pool, input.token, clientId, resource);
    }
    res.status(200).end();
  });

  app.get(mcpIdentityPath, async (req, res) => {
    const token = mcpBearerToken(req.get('Authorization'));
    const identity = token && await readMcpToken(pool, resource, mcpSecretHash(token));
    if (!identity) return res.sendStatus(401);
    const allowed = await settings.readablePublications(identity.userId);
    res.json({ clientId: identity.clientId, resource: identity.resource, expiresAt: identity.expiresAt, allowed });
  });
}
