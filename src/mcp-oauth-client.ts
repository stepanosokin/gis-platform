import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { mcpAuthorizationMetadata, mcpLocalClient, mcpProtectedResource, mcpReadScope } from './mcp-auth-contract.js';

const protectedResource = z.object({
  resource: z.string(), authorization_servers: z.array(z.string()), scopes_supported: z.array(z.string()),
});
const serverMetadata = z.object({
  issuer: z.string(), authorization_endpoint: z.string(), token_endpoint: z.string(),
  revocation_endpoint: z.string().optional(),
  code_challenge_methods_supported: z.array(z.string()),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
});
const tokenResponse = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1).optional(),
  token_type: z.string().regex(/^Bearer$/i), expires_in: z.number().int().positive(),
});
type TokenPair = z.infer<typeof tokenResponse>;

export class McpOAuthUnavailableError extends Error {
  constructor() { super('MCP authorization or reading is temporarily unavailable.'); }
}

export class McpOAuthReauthorizationError extends Error {
  constructor() { super('Authorize GIS Platform MCP again in your browser.'); }
}

async function metadata(url: URL) {
  const response = await fetch(url, {
    headers: { Connection: 'close' }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Could not discover MCP authorization.');
  }
  return response.json() as Promise<unknown>;
}

function endpoint(value: string, issuer: string) {
  const url = new URL(value);
  if (url.origin !== issuer || url.username || url.password || url.hash) {
    throw new Error('Invalid MCP authorization endpoint.');
  }
  return url;
}

async function discoverAuthorization(resource: string) {
  const url = new URL(resource);
  const { origin } = url;
  if (resource !== `${origin}/mcp` ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
    throw new Error('Expected the canonical GIS Platform MCP URL.');
  }
  const protectedMetadata = protectedResource.parse(await metadata(new URL(mcpProtectedResource, origin)));
  if (protectedMetadata.resource !== resource || !protectedMetadata.authorization_servers.includes(origin) ||
      !protectedMetadata.scopes_supported.includes(mcpReadScope)) {
    throw new Error('MCP resource metadata does not match the deployment.');
  }
  const server = serverMetadata.parse(await metadata(new URL(mcpAuthorizationMetadata, origin)));
  if (server.issuer !== origin || !server.code_challenge_methods_supported.includes('S256')) {
    throw new Error('MCP authorization server metadata does not match the deployment.');
  }
  return server;
}

/** Keep this pending flow in the client process. Open authorizationUrl in the user's browser. */
export async function startMcpAuthorization(resource: string, redirectUri: string) {
  const callback = new URL(redirectUri);
  if (redirectUri !== `http://127.0.0.1:${callback.port}/callback` || Number(callback.port) <= 1023) {
    throw new Error('Expected a local HTTP callback on 127.0.0.1.');
  }
  const server = await discoverAuthorization(resource);
  const authorizationUrl = endpoint(server.authorization_endpoint, server.issuer);
  const tokenUrl = endpoint(server.token_endpoint, server.issuer);
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  for (const [key, value] of Object.entries({
    response_type: 'code', client_id: mcpLocalClient, redirect_uri: redirectUri, resource, scope: mcpReadScope,
    state, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })) authorizationUrl.searchParams.set(key, value);

  let exchanged = false;
  return {
    authorizationUrl: authorizationUrl.href,
    async exchange(callbackUrl: string) {
      const received = new URL(callbackUrl);
      const params = received.searchParams;
      const issuers = params.getAll('iss');
      if (`${received.origin}${received.pathname}` !== redirectUri || received.username || received.password ||
          received.hash || params.getAll('state').length !== 1 || params.get('state') !== state) {
        throw new Error('The MCP authorization response does not match this request.');
      }
      if (issuers.length > 1 || (issuers.length === 0 && server.authorization_response_iss_parameter_supported) ||
          (issuers.length === 1 && issuers[0] !== server.issuer)) {
        throw new Error('The MCP authorization response has an invalid issuer.');
      }
      if (params.has('error')) throw new Error('MCP authorization was declined or failed.');
      const codes = params.getAll('code');
      if (exchanged || codes.length !== 1 || !codes[0]) throw new Error('A fresh MCP authorization code is required.');
      exchanged = true;
      const response = await fetch(tokenUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Connection: 'close' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: mcpLocalClient,
          redirect_uri: redirectUri, resource, code: codes[0], code_verifier: verifier }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Could not exchange the MCP authorization code.');
      }
      return tokenResponse.parse(await response.json());
    },
  };
}

async function oauthFetch(url: string | URL, init: RequestInit, timeout = 10_000) {
  const deadline = AbortSignal.timeout(timeout);
  try {
    const response = await fetch(url, { ...init, redirect: 'error',
      signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
    if (response.status < 500) return response;
    await response.body?.cancel();
  } catch {
    if (init.signal?.aborted) throw init.signal.reason;
  }
  throw new McpOAuthUnavailableError();
}

function invalidToken(response: Response) {
  const challenge = response.headers.get('WWW-Authenticate');
  return response.status === 401 && challenge !== null && /^Bearer\s/i.test(challenge) &&
    /(?:^Bearer\s|,)\s*error\s*=\s*(?:"invalid_token"|invalid_token)(?:\s*,|\s*$)/i.test(challenge);
}

interface McpReadRequest {
  body: string;
  headers?: HeadersInit;
  signal?: AbortSignal;
}

interface ConcurrentReads {
  count: number;
  refresh?: Promise<TokenPair>;
}

/** Reuse one session for concurrent MCP reads. Credentials stay in the calling process. */
export async function openMcpOAuthSession(resource: string, credentials: TokenPair) {
  const server = await discoverAuthorization(resource);
  const tokenUrl = endpoint(server.token_endpoint, server.issuer);
  const revokeUrl = server.revocation_endpoint && endpoint(server.revocation_endpoint, server.issuer);
  let pair: TokenPair | undefined = tokenResponse.parse(credentials);
  const pendingReads = new WeakMap<TokenPair, ConcurrentReads>();

  async function refresh(rejected: TokenPair, pending: ConcurrentReads): Promise<TokenPair> {
    const refreshToken = pair?.refresh_token;
    if (!pair || !refreshToken) throw new McpOAuthReauthorizationError();
    if (pair !== rejected) return pair;
    return pending.refresh ??= (async () => {
      const response = await oauthFetch(tokenUrl, {
        method: 'POST', headers: { Connection: 'close' }, body: new URLSearchParams({
          grant_type: 'refresh_token', client_id: mcpLocalClient, resource, refresh_token: refreshToken,
        }),
      });
      if (response.ok) {
        let renewed: TokenPair;
        try {
          renewed = tokenResponse.parse(await response.json());
        } catch {
          throw new McpOAuthUnavailableError();
        }
        if (!renewed.refresh_token) throw new McpOAuthUnavailableError();
        // A local revocation may complete while the refresh request was in flight.
        if (!pair) throw new McpOAuthReauthorizationError();
        pair = renewed;
        return renewed;
      }
      let code: unknown;
      try {
        code = (await response.json())?.error;
      } catch {
        throw new McpOAuthUnavailableError();
      }
      if (code === 'invalid_grant') {
        pair = undefined;
        throw new McpOAuthReauthorizationError();
      }
      throw new Error('MCP authorization could not be refreshed.');
    })();
  }

  return {
    async read({ body, headers, signal }: McpReadRequest): Promise<Response> {
      if (!pair) throw new McpOAuthReauthorizationError();
      const requestHeaders = new Headers(headers);
      requestHeaders.set('Connection', 'close');
      const send = (token: TokenPair) => {
        requestHeaders.set('Authorization', `Bearer ${token.access_token}`);
        return oauthFetch(resource, { method: 'POST', body, headers: requestHeaders, signal }, 35_000);
      };
      const sent = pair;
      const pending = pendingReads.get(sent) ?? { count: 0 };
      pendingReads.set(sent, pending);
      pending.count++;
      try {
        const result = await send(sent);
        if (!invalidToken(result)) return result;
        await result.body?.cancel();
        const renewed = await refresh(sent, pending);
        const retry = await send(renewed);
        if (!invalidToken(retry)) return retry;
        await retry.body?.cancel();
        if (pair === renewed) pair = undefined;
        throw new McpOAuthReauthorizationError();
      } finally {
        pending.count--;
        // A slower 401 for this pair must share the refresh outcome, including a dropped response.
        if (!pending.count) pendingReads.delete(sent);
      }
    },
    async revoke() {
      if (!pair) return;
      if (!revokeUrl) throw new Error('This deployment does not advertise OAuth revocation.');
      const response = await oauthFetch(revokeUrl, {
        method: 'POST', headers: { Connection: 'close' },
        body: new URLSearchParams({ client_id: mcpLocalClient, token: pair.refresh_token ?? pair.access_token }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('MCP authorization could not be revoked.');
      }
      pair = undefined;
    },
  };
}
