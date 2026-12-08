// Local #97 probe. The shell prints a challenge and outcomes, never the verifier or either token.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const [action, originArgument, slot, code, clientId] = process.argv.slice(2);
const origin = new URL(originArgument);
if (origin.origin !== originArgument || origin.protocol !== 'http:' || origin.hostname !== 'localhost' || !origin.port) {
  throw new Error('Expected the localhost origin printed by the prototype stand.');
}
const grantType = 'urn:gis:prototype:publication-exchange';
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const featureRoot = '/pygeoapi/features';
const publicationPath = '/collections/private-places/items/central';

if (action === 'prepare') {
  const directory = await mkdtemp(join(tmpdir(), 'gis97-'));
  const verifier = randomBytes(32).toString('base64url');
  await writeFile(join(directory, 'pending'), JSON.stringify({ verifier, origin: origin.origin }), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({
    slot: basename(directory),
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  }));
} else if (action === 'read') {
  if (!/^gis97-[a-zA-Z0-9]{6}$/.test(slot) || !secretPattern.test(code) || !clientId) throw new Error('Invalid exchange arguments.');
  const file = join(tmpdir(), slot, 'pending');
  const pending = JSON.parse(await readFile(file, 'utf8'));
  if (pending.origin !== origin.origin || !secretPattern.test(pending.verifier)) throw new Error('Exchange origin mismatch.');
  await unlink(file);
  const response = await fetch(new URL('/api/auth/oauth/token', origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({ grant_type: grantType, code, client_id: clientId,
      resource: origin.origin + '/publication-api', code_verifier: pending.verifier }),
  });
  if (!response.ok) throw new Error(`Token exchange HTTP ${response.status}`);
  const { access_token: token } = await response.json();
  if (typeof token !== 'string' || !token.startsWith('gis-prototype-')) throw new Error('Expected a publication API token.');
  const read = (path) => fetch(new URL(featureRoot + path, origin), {
    redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${token}` },
  });
  const schema = await read('/openapi?f=json');
  const schemaContainsPublication = schema.ok && Object.keys((await schema.json()).paths ?? {})
    .some((path) => path.startsWith('/collections/private-places/'));
  const object = await read(publicationPath + '?f=json');
  const objectIsCentral = object.ok && (await object.json()).id === 'central';
  console.log(JSON.stringify({ schemaHttp: schema.status, schemaContainsPublication, objectHttp: object.status, objectIsCentral }));
  if (!schemaContainsPublication || !objectIsCentral) process.exitCode = 1;
} else {
  throw new Error('Expected prepare or read.');
}
