import { z } from 'zod';
import { mcpLocalClient } from './mcp-auth-contract.js';

const codexMetadataUrl = 'https://chatgpt.com/oauth/codex/client.json';
const metadataUrls = new Set([
  codexMetadataUrl,
  'https://opencode.ai/oauth/opencode/client.json',
]);
const maximumDocumentBytes = 16_384;
const loopbackPattern = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::([1-9][0-9]{0,4}))?(\/[^\s\\?#]*)$/;
const documentSchema = z.object({
  client_id: z.string(),
  client_name: z.string().trim().min(1),
  redirect_uris: z.array(z.url()).min(1),
  token_endpoint_auth_method: z.literal('none'),
});

export function isMcpClientId(id: string) {
  return id === mcpLocalClient || metadataUrls.has(id);
}

function loopbackWithoutPort(uri: string) {
  const match = loopbackPattern.exec(uri);
  if (!match || match[0] !== uri) return undefined;
  const [, host, port, path] = match;
  if (Number(port) > 65535 || !URL.canParse(uri) || new URL(uri).pathname !== path) return undefined;
  return `http://${host}${path}`;
}

function documentedRedirects(document: unknown, clientId: string) {
  const parsed = documentSchema.parse(document);
  if (parsed.client_id !== clientId) throw new Error('MCP client metadata identity does not match.');
  return new Set(parsed.redirect_uris.map(loopbackWithoutPort).filter(uri => uri !== undefined));
}

function cacheUntil(headers: Headers) {
  const policy = headers.get('Cache-Control') ?? '';
  if (/(?:^|,)\s*(?:no-store|no-cache)\b/i.test(policy)) return 0;
  const seconds = (name: string) =>
    Number(new RegExp(`(?:^|,)\\s*${name}="?(\\d+)"?\\s*(?:,|$)`, 'i').exec(policy)?.[1]);
  const shared = seconds('s-maxage');
  const maxAge = Number.isFinite(shared) ? shared : seconds('max-age');
  const now = Date.now();
  const age = Math.max(0, Number(headers.get('Age')) || 0);
  const remaining = Number.isFinite(maxAge)
    ? (maxAge - age) * 1000
    : Date.parse(headers.get('Expires') ?? '') - now;
  return now + Math.min(Math.max(0, remaining || 0), 3_600_000);
}

async function readDocument(response: Response) {
  if (!response.ok || !response.body ||
      response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    await response.body?.cancel();
    throw new Error('MCP client metadata is unavailable.');
  }
  const body = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (let chunk = await body.read(); !chunk.done; chunk = await body.read()) {
      bytes += chunk.value.byteLength;
      if (bytes > maximumDocumentBytes) throw new Error('MCP client metadata is too large.');
      chunks.push(chunk.value);
    }
    const document: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return document;
  } finally {
    await body.cancel();
  }
}

export function createMcpClientMetadata() {
  const cache = new Map<string, { expiresAt: number; request: Promise<Set<string>> }>();

  async function readRedirects(clientId: string) {
    const stored = cache.get(clientId);
    if (stored && stored.expiresAt > Date.now()) return stored.request;
    const entry = {
      expiresAt: Infinity,
      request: (async () => {
        const response = await fetch(clientId, {
          headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(4_000),
        });
        return { redirects: documentedRedirects(await readDocument(response), clientId),
          expiresAt: cacheUntil(response.headers) };
      })().then(({ redirects, expiresAt }) => {
        entry.expiresAt = expiresAt;
        if (expiresAt <= Date.now()) cache.delete(clientId);
        return redirects;
      }, (error: unknown) => {
        cache.delete(clientId);
        throw error;
      }),
    };
    cache.set(clientId, entry);
    return entry.request;
  }

  return {
    async allowsRedirect(clientId: string, redirect: string) {
      if (clientId === mcpLocalClient) {
        return /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/callback$/.test(redirect) &&
          URL.canParse(redirect) && Number(new URL(redirect).port) > 1023;
      }
      const loopback = loopbackWithoutPort(redirect);
      if (!loopback || !metadataUrls.has(clientId)) return false;
      if (clientId === codexMetadataUrl) {
        const { default: document } = await import('./codex-client-metadata.json', { with: { type: 'json' } });
        return documentedRedirects(document, clientId).has(loopback);
      }
      return (await readRedirects(clientId)).has(loopback);
    },
  };
}
