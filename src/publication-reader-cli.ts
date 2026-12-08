import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, open, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const slotPattern = /^gis-publication-[A-Za-z0-9]{6}$/;
const exchangePattern = /^[A-Za-z0-9_-]{43}$/;
const requestTimeout = 30_000;

function readOrigin(value?: string) {
  if (!value) throw new Error('Supply the GIS Platform origin.');
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (value !== url.origin || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
    throw new Error('Use an HTTPS origin or an HTTP loopback origin for a local test.');
  }
  return url.origin;
}

function localPath(slot?: string) {
  if (!slot || !slotPattern.test(slot)) throw new Error('Invalid local exchange slot.');
  return join(tmpdir(), slot);
}

function safeUrl(origin: string, value: string) {
  const url = new URL(value, origin);
  if (url.origin !== origin || url.username || url.password || url.hash) {
    throw new Error('The publication URL must belong to the same GIS Platform origin.');
  }
  return url;
}

async function prepare(origin: string) {
  const directory = await mkdtemp(join(tmpdir(), 'gis-publication-'));
  const verifier = randomBytes(32).toString('base64url');
  await writeFile(join(directory, 'pending.json'), JSON.stringify({ origin, verifier }), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ slot: basename(directory), challenge: createHash('sha256').update(verifier).digest('base64url') }));
}

async function exchange(origin: string, slot: string, code: string, clientId: string) {
  if (!exchangePattern.test(code) || !clientId) throw new Error('Invalid exchange code or client ID.');
  const directory = localPath(slot);
  const file = join(directory, 'pending.json');
  const pending = JSON.parse(await readFile(file, 'utf8'));
  if (pending.origin !== origin || typeof pending.verifier !== 'string' || !exchangePattern.test(pending.verifier)) {
    throw new Error('The local challenge was prepared for another origin.');
  }
  await unlink(file);
  await rmdir(directory);
  const response = await fetch(new URL('/api/auth/oauth/token', origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(requestTimeout),
    body: new URLSearchParams({
      grant_type: 'urn:gis:oauth:publication-exchange',
      code, client_id: clientId, code_verifier: pending.verifier, resource: origin + '/publication-api',
    }),
  });
  if (!response.ok) throw new Error(`Publication token exchange failed with HTTP ${response.status}.`);
  const { access_token: token } = await response.json();
  if (typeof token !== 'string' || !token.startsWith('gis-publication-')) throw new Error('Unexpected publication access token.');
  return token;
}

async function read(origin: string, slot: string, code: string, clientId: string, method: string, target: string, file?: string) {
  if (method !== 'GET' && method !== 'POST') throw new Error('Use GET or POST to read a publication.');
  const url = safeUrl(origin, target);
  const body = method === 'POST' ? await readFile(file ?? '', 'utf8') : undefined;
  const token = await exchange(origin, slot, code, clientId);
  const response = await fetch(url, {
    method, redirect: 'error', signal: AbortSignal.timeout(requestTimeout),
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body,
  });
  const contentType = response.headers.get('content-type');
  if (!response.ok) throw new Error(`Publication request failed with HTTP ${response.status}.`);
  if (file && method === 'GET') {
    const output = await open(file, 'wx', 0o600);
    try {
      if (response.body) await pipeline(response.body, output.createWriteStream());
      else await output.close();
    } catch (error) {
      await output.close();
      await unlink(file);
      throw error;
    }
    console.log(JSON.stringify({ status: response.status, contentType, file }));
  } else if (response.status === 204) {
    console.log(JSON.stringify({ status: 204 }));
  } else if (/json|^text\//i.test(contentType ?? '')) {
    console.log(await response.text());
  } else {
    await response.body?.cancel();
    throw new Error('Use GET with an output file for non-text publication responses.');
  }
}

try {
  const [action, originArgument, slot, code, clientId, method, target, file] = process.argv.slice(2);
  const origin = readOrigin(originArgument);
  if (action === 'prepare') await prepare(origin);
  else if (action === 'read' && slot && code && clientId && method && target) await read(origin, slot, code, clientId, method, target, file);
  else throw new Error('Use prepare ORIGIN or read ORIGIN SLOT CODE CLIENT_ID GET|POST URL [FILE].');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Publication request failed.');
  process.exitCode = 1;
}
