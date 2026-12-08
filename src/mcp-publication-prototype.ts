import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { mcpOpaqueSecretPattern, mcpTokenPath } from './mcp-auth-contract.js';
import { mcpSecretHash, readMcpToken } from './mcp-oauth-store.js';

export const prototypeExchangePath = '/internal/mcp/publication-prototype';
export const prototypeGrant = 'urn:gis:prototype:publication-exchange';
export const prototypeTokenPrefix = 'gis-prototype-';

export function publicationPrototype(pool: Pool, mcpResource: string) {
  const origin = new URL(mcpResource).origin;
  const resource = origin + '/publication-api';
  type Owner = { id: string; clientId: string; expiresAt: number };
  type Exchange = { owner: Owner; challenge: string; expiresAt: number };
  type ApiToken = { owner: Owner; expiresAt: number };
  const consents = new Map<string, number>();
  const exchanges = new Map<string, Exchange>();
  const apiTokens = new Map<string, ApiToken>();
  const secret = () => randomBytes(32).toString('base64url');
  const lookup = (token: string) => readMcpToken(pool, mcpResource, 'hash', mcpSecretHash(token));
  const active = (owner: Owner) => readMcpToken(pool, mcpResource, 'id', owner.id);

  function prune<T>(entries: Map<string, T>, expiry: (entry: T) => number) {
    for (const [key, entry] of entries) if (expiry(entry) <= Date.now()) entries.delete(key);
    if (entries.size >= 128) entries.delete(entries.keys().next().value!);
  }

  return {
    async recordConsent(accessToken: string) {
      const owner = await lookup(accessToken);
      if (!owner) return;
      prune(consents, (expiry) => expiry);
      consents.set(owner.id, owner.expiresAt * 1000);
    },
    async begin(accessToken: string, challenge: string) {
      if (!mcpOpaqueSecretPattern.test(challenge)) return null;
      const owner = await lookup(accessToken);
      if (!owner || (consents.get(owner.id) ?? 0) <= Date.now()) return null;
      prune(exchanges, ({ expiresAt }) => expiresAt);
      const code = secret();
      exchanges.set(mcpSecretHash(code), { owner, challenge, expiresAt: Date.now() + 120_000 });
      return { status: 'publication_exchange_ready', code, client_id: owner.clientId, resource, token_endpoint: origin + mcpTokenPath };
    },
    async redeem(code: string, verifier: string, clientId: string, target: string) {
      if (target !== resource || !mcpOpaqueSecretPattern.test(code) || !mcpOpaqueSecretPattern.test(verifier)) return null;
      const key = mcpSecretHash(code);
      const exchange = exchanges.get(key);
      if (!exchange || exchange.expiresAt <= Date.now() || exchange.owner.clientId !== clientId ||
          exchange.challenge !== mcpSecretHash(verifier)) return null;
      // Consume before yielding so parallel redemptions cannot mint two tokens.
      exchanges.delete(key);
      if (!await active(exchange.owner)) return null;
      const expiresAt = Math.min(exchange.owner.expiresAt * 1000, Date.now() + 120_000);
      const accessToken = prototypeTokenPrefix + secret();
      prune(apiTokens, (entry) => entry.expiresAt);
      apiTokens.set(mcpSecretHash(accessToken), { owner: exchange.owner, expiresAt });
      return { access_token: accessToken, token_type: 'Bearer', expires_in: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)) };
    },
    async readUser(token: string) {
      const entry = apiTokens.get(mcpSecretHash(token));
      if (entry && entry.expiresAt > Date.now()) return (await active(entry.owner))?.userId;
    },
  };
}
