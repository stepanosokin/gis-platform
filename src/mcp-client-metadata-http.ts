import dns from 'node:dns';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';

const nonPublic = new BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(prefix, bits);
for (const [prefix, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) nonPublic.addSubnet(prefix, bits, 'ipv6');
const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');

export function mcpClientMetadataUrl(clientId: string) {
  if (clientId.length > 1024 || !clientId.startsWith('https://') || /[\s\\#]/.test(clientId)) return undefined;
  const url = URL.parse(clientId);
  if (!url || url.username || url.password || url.pathname === '/') return undefined;
  const hostname = url.hostname.replace(/\.$/, '');
  if (!hostname.includes('.') || !/^[a-z0-9.-]+$/.test(hostname) || isIP(hostname) ||
      hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    return undefined;
  }
  const rawPath = clientId.slice('https://'.length).split('?')[0];
  if (rawPath?.split('/')[0]?.includes('@') || /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath ?? '')) return undefined;
  return url;
}

// Use the checked addresses for the TLS connection itself, with no second DNS lookup.
const publicLookup: LookupFunction = (hostname, options, done) => {
  dns.lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return done(error, []);
    const available = addresses.filter(({ address, family }) => family === 4
      ? !nonPublic.check(address)
      : globalIpv6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6'));
    if (!available.length || available.length !== addresses.length) {
      return done(new Error('The metadata host must resolve to public addresses.'), []);
    }
    const first = available[0]!;
    if (options.all) return done(null, available);
    done(null, first.address, first.family);
  });
};

export function fetchMcpClientMetadata(url: URL) {
  return new Promise<Response>((resolve, reject) => {
    const request = https.get(url, {
      agent: false, lookup: publicLookup,
      signal: AbortSignal.timeout(4_000), headers: { Accept: 'application/json' },
    }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error('MCP client metadata is unavailable.'));
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const body = Readable.toWeb(response) as ReadableStream<Uint8Array>;
      resolve(new Response(body, { headers }));
    });
    request.on('error', reject);
  });
}
