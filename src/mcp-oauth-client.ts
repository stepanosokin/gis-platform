import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { mcpAuthorizationMetadata, mcpLocalClient, mcpProtectedResource, mcpReadScope } from './mcp-auth-contract.js';

const protectedResource = z.object({
  resource: z.string(), authorization_servers: z.array(z.string()), scopes_supported: z.array(z.string()),
});
const serverMetadata = z.object({
  issuer: z.string(), authorization_endpoint: z.string(), token_endpoint: z.string(),
  code_challenge_methods_supported: z.array(z.string()),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
});
const tokenResponse = z.object({
  access_token: z.string().min(1), token_type: z.string().regex(/^Bearer$/i), expires_in: z.number().int().positive(),
});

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

/** Keep this pending flow in the client process. Open authorizationUrl in the user's browser. */
export async function startMcpAuthorization(resource: string, redirectUri: string) {
  const url = new URL(resource);
  const { origin } = url;
  if (resource !== `${origin}/mcp` ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
    throw new Error('Expected the canonical GIS Platform MCP URL.');
  }
  const callback = new URL(redirectUri);
  if (redirectUri !== `http://127.0.0.1:${callback.port}/callback` || Number(callback.port) <= 1023) {
    throw new Error('Expected a local HTTP callback on 127.0.0.1.');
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
