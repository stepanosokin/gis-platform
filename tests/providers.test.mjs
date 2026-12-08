import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { parse, stringify } from 'yaml';
import { connectMcp, connectModernMcp, mcpInitialize, mcpRequest, mcpVersion, modernMcpRequest, modernMcpVersion, responseMessage } from './mcp-client.mjs';
import { startMcpAuthorization } from '../dist/mcp-oauth-client.js';

const run = promisify(execFile);
const file = process.env.GIS_TEST_CONFIG;
const gateway = process.env.GIS_TEST_PUBLIC_URL;
const project = process.env.COMPOSE_PROJECT_NAME;
const builtInFeatures = '/pygeoapi/features';
const base = 'geopython/pygeoapi:0.24.0@sha256:a62895f2585ef1fcd1fc97ec35bf13177becc1334a622172a2c5c4d2145b8f0a';
const registryImage = 'registry:3@sha256:82f6ff4a7f982960c8aa51617fea3aabc485df6e55cce80d22deb1de36f1bc3c';

async function cli(...args) {
  const result = await run(process.execPath, ['dist/cli.js', ...args, '--json'], { windowsHide: true })
    .catch((error) => {
      if (typeof error.code !== 'number') throw error;
      return { ...error, exitCode: error.code };
    });
  return { ...JSON.parse(result.stdout), exitCode: result.exitCode ?? 0 };
}

async function docker(...args) {
  return (await run('docker', args, { windowsHide: true })).stdout.trim();
}

async function get(path, expected = 200) {
  const res = await fetch(gateway + path, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, expected, path);
  return res;
}

async function integrationFile(name, api = {}, volumes = { cache: '/provider-cache' }) {
  const integration = join(dirname(file), `${name}.yaml`);
  await writeFile(integration, stringify({
    type: 'pygeoapi', api: { protocol: 'features', scheme: 'http', port: 8081, base_path: '/',
      public_root: '/features', links: 'canonical', readiness: '/openapi?f=json', ...api },
    volumes,
  }));
  return integration;
}

async function service(id) {
  const container = await docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', `label=com.docker.compose.service=provider-${id}`);
  if (!container) return null;
  const [details] = JSON.parse(await docker('inspect', container));
  return details;
}

async function applyConfig(config) {
  await writeFile(file, stringify(config));
  const plan = await cli('config', 'plan', file);
  assert.equal(plan.code, 'OK', plan.data.message);
  const applied = await cli('config', 'apply', plan.data.planId);
  assert.equal(applied.code, 'OK', applied.data.message);
  return plan.data;
}

async function availablePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function watchToolChanges(t, modern) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const method = 'subscriptions/listen';
  const response = await fetch(gateway + '/mcp', {
    method: modern ? 'POST' : 'GET', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(240_000)]),
    headers: { Accept: 'text/event-stream', 'MCP-Protocol-Version': modern ? modernMcpVersion : mcpVersion,
      ...(modern && { 'Content-Type': 'application/json', 'Mcp-Method': method }) },
    ...(modern && { body: JSON.stringify({ jsonrpc: '2.0', id: 51, method, params: {
      _meta: { 'io.modelcontextprotocol/protocolVersion': modernMcpVersion, 'io.modelcontextprotocol/clientCapabilities': {} },
      notifications: { toolsListChanged: true },
    } }) }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const decoded = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return async (expected) => {
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(buffer);
      if (boundary) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/).find((line) => line.startsWith('data: '))?.slice(6);
        if (data) {
          const notification = JSON.parse(data);
          assert.equal(notification.method, expected);
          if (modern) assert.equal(notification.params._meta['io.modelcontextprotocol/subscriptionId'], 51);
          return notification;
        }
      } else {
        const next = await decoded.read();
        assert.equal(next.done, false, `Stream closed before ${expected}`);
        buffer += next.value;
      }
    }
  };
}

test('archived adapter declarations keep HTTP routes outside the MCP tool registry', async (t) => {
  const original = await readFile(file, 'utf8');
  const before = (await cli('status')).data.currentVersion;
  t.after(async () => {
    try {
      if ((await cli('status')).data.currentVersion !== before) {
        const rollback = await cli('config', 'plan', '--rollback-to', before);
        assert.equal(rollback.code, 'OK', rollback.data.message);
        const applied = await cli('config', 'apply', rollback.data.planId);
        assert.equal(applied.code, 'OK', applied.data.message);
      }
    } finally {
      await writeFile(file, original);
    }
  });
  const config = parse(original);
  const email = 'adapter-reader@example.test';
  const password = 'test-adapter-passphrase-66';
  const mailpitPort = await availablePort();
  process.env.GIS_TEST_MAILPIT = `http://localhost:${mailpitPort}`;
  const { register, signIn, request } = await import('./access-client.mjs');
  config.auth = { mode: 'development', secret_file: 'adapter-auth-secret', postgres_password_file: 'adapter-db-password',
    mailpit_port: mailpitPort, administrator_emails: [email] };
  for (const key of ['secret_file', 'postgres_password_file']) {
    await writeFile(join(dirname(file), config.auth[key]), randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  // Set up the access services before opening the SSE streams.
  const baseline = await applyConfig(config);
  const clients = [await connectMcp(gateway), connectModernMcp(gateway)];
  const name = 'preview_collection';
  const initialized = JSON.parse(await responseMessage(await mcpInitialize(gateway))).result;
  assert.equal(initialized.capabilities.tools.listChanged, true);
  assert.equal((await clients[1]('server/discover')).capabilities.tools.listChanged, true);
  const tools = async (mcp) => (await mcp('tools/list')).tools.map(({ name }) => name).sort();
  const activeTools = ['describe_publication', 'get_web_map_template', 'list_publications', 'request_login'];
  for (const mcp of clients) assert.deepEqual(await tools(mcp), activeTools);
  const [legacy, modern] = await Promise.all([watchToolChanges(t, false), watchToolChanges(t, true)]);
  const acknowledged = await modern('notifications/subscriptions/acknowledged');
  assert.equal(acknowledged.params.notifications.toolsListChanged, true);
  const change = Promise.race([legacy('notifications/tools/list_changed'), modern('notifications/tools/list_changed')]);
  change.catch(() => {});
  const registry = await createRegistry(t);
  const custom = await pushImage(registry, 'adapter', 'mcp-operation', false, 'provider-operation-fixture.py');
  config.providers.preview = { type: 'pygeoapi', image: custom.pinned, environment: { GIS_TEST_ADAPTER_LABEL: 'preview-instance' },
    api: { protocols: ['features'], scheme: 'http', port: 80, base_path: '/', links: 'canonical', readiness: '/openapi' },
    mcp_adapter: { id: 'preview', version: 1, operations: [{ name, description: 'Read a preview from a Features publication',
      protocol: 'features', read: 'publication_get', path: 'mcp-reads/summary', query: ['limit'],
      input_schema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 4 } }, required: ['limit'] },
      output_schema: { type: 'object', properties: { collection: { type: 'string' }, sample_size: { type: 'integer' },
        adapter: { type: 'string' } }, required: ['collection', 'sample_size', 'adapter'] } }] } };
  const builtIn = config.publications.places.provider;
  config.providers.constructor = config.providers[builtIn];
  delete config.providers[builtIn];
  config.publications.places.provider = 'constructor';
  config.publications.preview = { ...config.publications.places, provider: 'preview' };
  const privateOperation = 'private_preview_only';
  config.providers.hidden = structuredClone(config.providers.preview);
  config.providers.hidden.mcp_adapter.id = 'hidden-preview';
  config.providers.hidden.mcp_adapter.operations.push({ ...config.providers.hidden.mcp_adapter.operations[0], name: privateOperation });
  config.publications['private-preview'] = { ...config.publications.preview, provider: 'hidden', access: 'private' };
  await applyConfig(config);
  const previewPath = '/preview/features/collections/preview/mcp-reads/summary';
  const privatePath = '/hidden/features/collections/private-preview/mcp-reads/summary';
  assert.deepEqual(await (await get(previewPath + '?limit=2')).json(),
    { collection: 'preview', sample_size: 2, adapter: 'preview-instance' });
  assert.equal((await request(privatePath)).status, 401);
  assert.equal((await request(previewPath, { method: 'POST' })).status, 404);
  for (const mcp of clients) {
    assert.deepEqual(await tools(mcp), activeTools);
    const catalog = await mcp('tools/call', { name: 'list_publications', arguments: { provider: 'preview' } });
    assert.deepEqual(catalog.structuredContent.publications.map(({ id }) => id), ['preview']);
  }
  await register(email, password);
  const cookie = await signIn(email, password);
  assert.equal((await request(privatePath, { headers: { Cookie: cookie } })).status, 200);
  const flow = await startMcpAuthorization(`${gateway}/mcp`, 'http://127.0.0.1:8765/callback');
  const authorize = new URL(flow.authorizationUrl);
  authorize.searchParams.set('decision', 'allow');
  const response = await request(authorize.pathname, { method: 'POST', body: authorize.searchParams,
    headers: { Cookie: cookie, Origin: gateway }, redirect: 'manual' });
  assert.equal(response.status, 303);
  const token = (await flow.exchange(response.headers.get('Location'))).access_token;
  const headers = { Authorization: `Bearer ${token}` };
  const authorized = [await connectMcp(gateway, headers), connectModernMcp(gateway, headers)];
  for (const mcp of authorized) assert.deepEqual(await tools(mcp), activeTools);
  for (const name of ['preview_collection', privateOperation]) {
    const params = { name, arguments: { publication_id: 'private-preview', limit: 1 } };
    const calls = await Promise.all([
      mcpRequest(gateway, 'tools/call', { id: 2, version: mcpVersion, headers, params }),
      modernMcpRequest(gateway, 'tools/call', { headers, params }),
    ]);
    for (const call of calls) {
      const result = JSON.parse(await responseMessage(call));
      assert.ok(result.error || result.result?.isError);
    }
  }
  assert.equal(await Promise.race([change.then(() => 'event'), setTimeout(800, 'unchanged')]), 'unchanged');

  config.providers.other = structuredClone(config.providers.preview);
  delete config.providers.other.api.protocols;
  Object.assign(config.providers.other.api, { protocol: 'features', public_root: '/etc/caddy/gis' });
  config.providers.other.environment.GIS_TEST_ADAPTER_LABEL = 'other-instance';
  config.publications.other = { ...config.publications.preview, provider: 'other' };
  const stable = await applyConfig(config);
  assert.deepEqual(await (await get('/etc/caddy/gis/collections/other/mcp-reads/summary?limit=1')).json(),
    { collection: 'other', sample_size: 1, adapter: 'other-instance' });
  for (const mcp of clients) assert.deepEqual(await tools(mcp), activeTools);

  const conflict = structuredClone(config);
  conflict.providers.other.mcp_adapter.id = 'other-adapter';
  conflict.providers.other.mcp_adapter.operations[0].input_schema.properties.limit.maximum = 3;
  await writeFile(file, stringify(conflict));
  const rejected = await cli('config', 'plan', file);
  assert.equal(rejected.code, 'INVALID_CONFIG');
  assert.match(rejected.data.message, /preview_collection.*preview@1.*other-adapter@1/);
  assert.equal((await cli('status')).data.currentVersion, stable.planId);
  conflict.providers.other.mcp_adapter.operations[0].path = '../openapi';
  await writeFile(file, stringify(conflict));
  assert.equal((await cli('config', 'plan', file)).code, 'INVALID_CONFIG');

  for (const id of ['preview', 'other', 'hidden']) {
    config.providers[id].mcp_adapter.version = 2;
    config.providers[id].mcp_adapter.operations[0].input_schema.properties.limit.maximum = 2;
  }
  config.auth.administrator_emails = [];
  await writeFile(file, stringify(config));
  const candidate = await cli('config', 'plan', file);
  assert.equal(candidate.code, 'OK', candidate.data.message);
  const source = resolve(dirname(file), Object.values(config.sources)[0].path);
  const data = await readFile(source, 'utf8');
  try {
    await writeFile(source, `${data}\n`);
    assert.equal((await cli('config', 'apply', candidate.data.planId)).code, 'APPLY_FAILED');
  } finally {
    await writeFile(source, data);
  }
  assert.equal((await cli('status')).data.currentVersion, stable.planId);
  assert.equal(await Promise.race([change.then(() => 'event'), setTimeout(800, 'unchanged')]), 'unchanged');
  const schema = await applyConfig(config);
  assert.equal((await request(privatePath, { headers: { Cookie: cookie } })).status, 403);
  for (const mcp of [...clients, ...authorized]) assert.deepEqual(await tools(mcp), activeTools);

  delete config.providers.preview.mcp_adapter;
  delete config.providers.other.mcp_adapter;
  delete config.providers.hidden.mcp_adapter;
  await applyConfig(config);
  await get(previewPath, 404);
  for (const mcp of clients) assert.deepEqual(await tools(mcp), activeTools);
  for (const [target, expected] of [[schema.planId, 200], [baseline.planId, 404]]) {
    const rollback = await cli('config', 'plan', '--rollback-to', target);
    assert.equal(rollback.code, 'OK', rollback.data.message);
    const applied = await cli('config', 'apply', rollback.data.planId);
    assert.equal(applied.code, 'OK', applied.data.message);
    await get(previewPath + '?limit=1', expected);
    for (const mcp of clients) assert.deepEqual(await tools(mcp), activeTools);
  }
  assert.equal(await Promise.race([change.then(() => 'event'), setTimeout(800, 'unchanged')]), 'unchanged');

  const [legacyRegistry, modernRegistry] = await Promise.all([watchToolChanges(t, false), watchToolChanges(t, true)]);
  await modernRegistry('notifications/subscriptions/acknowledged');
  const changed = Promise.all([legacyRegistry, modernRegistry].map((watch) => watch('notifications/tools/list_changed')));
  changed.catch(() => {});
  const restricted = { ...parse(original), auth: config.auth };
  for (const publication of Object.values(restricted.publications)) publication.access = 'registered';
  await applyConfig(restricted);
  await changed;
  for (const mcp of clients) {
    assert.deepEqual(await tools(mcp), activeTools.filter((name) => name !== 'get_web_map_template'));
  }
});

test('explicit provider prefixes isolate publications moved from the built-in instance', async (t) => {
  const original = await readFile(file, 'utf8');
  t.after(() => writeFile(file, original));
  const config = parse(original);
  const previous = await cli('status');
  assert.equal(previous.code, 'OK', previous.data.message);
  const legacy = config.publications.places;
  config.providers['provider-pygeoapi'] = { type: 'pygeoapi', image: base,
    api: { protocols: ['features', 'maps', 'tiles'], public_prefix: 'combined', scheme: 'http',
      port: 80, base_path: '/', links: 'canonical', readiness: '/openapi' } };
  config.providers['provider-pygeoapi-archive'] = { type: 'pygeoapi', image: base,
    api: { ...config.providers['provider-pygeoapi'].api, protocols: ['features'] } };
  delete config.providers['provider-pygeoapi-archive'].api.public_prefix;
  config.publications.places = { ...legacy, provider: 'provider-pygeoapi' };
  config.publications['other-places'] = legacy;
  config.publications['archive-places'] = { ...legacy, provider: 'provider-pygeoapi-archive' };
  const plan = await applyConfig(config);
  const mcp = await connectMcp(gateway);
  const list = (args) => mcp('tools/call', { name: 'list_publications', arguments: args });
  const { publications, protocol_roots } = (await list({ protocol: 'features' })).structuredContent;
  assert.deepEqual(publications.map(({ id, provider, url }) => [id, provider, url]), [
    ['archive-places', 'provider-pygeoapi-archive', gateway + '/provider-pygeoapi-archive/features/collections/archive-places'],
    ['other-places', legacy.provider, gateway + builtInFeatures + '/collections/other-places'],
    ['places', 'provider-pygeoapi', gateway + '/combined/features/collections/places'],
  ]);
  const roots = ['/provider-pygeoapi-archive/features', builtInFeatures, '/combined/features'].map((root) => ({
    protocol_root: gateway + root,
    openapi_url: gateway + root + '/openapi?f=json',
  }));
  assert.deepEqual(publications.map(({ protocol_root }) => protocol_root), roots.map(({ protocol_root }) => protocol_root));
  assert.deepEqual(protocol_roots, roots);
  const home = await (await get('/')).text();
  for (const { id, url, protocol_root } of publications) {
    const { structuredContent: described } = await mcp('tools/call', {
      name: 'describe_publication', arguments: { publication_id: id },
    });
    assert.match(home, new RegExp(`href="${RegExp.escape(url)}">[^<]*</a> <a href="${RegExp.escape(described.openapi_url)}">OpenAPI</a>`));
    assert.ok(home.includes(`href="${protocol_root}?f=html">features</a> <a href="${described.openapi_url}">OpenAPI</a>`));
  }
  const first = (await list({ protocol: 'features', limit: 1 })).structuredContent;
  assert.deepEqual(first.protocol_roots, [roots[0]]);
  const second = (await list({ cursor: first.next_cursor })).structuredContent;
  assert.deepEqual(second.protocol_roots, [roots[1]]);
  assert.deepEqual((await list({ provider: 'provider-pygeoapi' })).structuredContent.publications, [publications[2]]);
  const moved = plan.publications.find(({ publicationId }) => publicationId === 'places');
  assert.equal(moved.previousUrl, gateway + builtInFeatures + '/collections/places');
  assert.equal(moved.newUrl, gateway + '/combined/features/collections/places');
  assert.equal(moved.personalGrants, 'preserve');
  const [instance] = JSON.parse(await docker('inspect', `${project}-provider-pygeoapi-1`));
  assert.ok(instance.State.Running);
  assert.deepEqual(instance.HostConfig.PortBindings ?? {}, {});
  const data = await (await get('/combined/features/collections/places/items?f=json&limit=1')).json();
  assert.equal(data.features.length, 1);
  const next = data.links.find(({ rel }) => rel === 'next').href;
  assert.equal(next.startsWith(gateway + '/combined/features/collections/places/items?'), true);
  assert.equal((await (await get(next.slice(gateway.length))).json()).features.length, 1);
  await get('/provider-pygeoapi-archive/features/collections/archive-places/items?f=json');
  await get(builtInFeatures + '/collections/other-places/items?f=json');
  await get(builtInFeatures + '/collections/places/items?f=json', 404);
  await get('/combined/maps/collections/places/items?f=json', 404);
  await get('/provider-pygeoapi-archive/features/collections/places/items?f=json', 404);
  for (const [root, ids] of [['/combined/features', ['places']], ['/combined/maps', []],
    ['/combined/tiles', []], [builtInFeatures, ['other-places']]]) {
    const catalog = await (await get(`${root}/collections?f=json`)).json();
    assert.deepEqual(catalog.collections.map(({ id }) => id), ids);
    const openapi = await (await get(`${root}/openapi?f=json`)).json();
    assert.equal(openapi.servers[0].url, gateway + root);
    assert.equal(Boolean(openapi.paths['/collections/places/items']), ids.includes('places'));
    await get(`${root}/conformance?f=json`);
  }

  const rollback = await cli('config', 'plan', '--rollback-to', previous.data.currentVersion);
  assert.equal(rollback.code, 'OK', rollback.data.message);
  const restored = await cli('config', 'apply', rollback.data.planId);
  assert.equal(restored.code, 'OK', restored.data.message);
  await get(builtInFeatures + '/collections/places/items?f=json');
  await get('/combined/features/collections/places/items?f=json', 404);
});

test('adding a provider persists its Compose service and serves Features through Caddy', async () => {
  const integration = await integrationFile('provider', {}, { 'cache-data': '/provider-cache' });
  const added = await cli('provider', 'add', 'extra', base, integration, file);
  assert.equal(added.code, 'OK', added.data.message);
  assert.equal(parse(await readFile(file, 'utf8')).providers.extra.image, base);
  const details = await service('extra');
  assert.ok(details?.State.Running);
  assert.equal(details.Config.Image, base);
  assert.deepEqual(details.HostConfig.PortBindings ?? {}, {});
  const separate = await integrationFile('separate-provider', {}, { data: '/provider-cache' });
  const second = await cli('provider', 'add', 'extra-cache', base, separate, file);
  assert.equal(second.code, 'OK', second.data.message);
  const other = await service('extra-cache');
  const cache = (container) => container.Mounts.find(({ Destination }) => Destination === '/provider-cache').Name;
  assert.notEqual(cache(details), cache(other));

  const config = parse(await readFile(file, 'utf8'));
  config.publications.extra = { ...config.publications.places, provider: 'extra' };
  await applyConfig(config);
  const collection = await (await get('/features/collections/extra?f=json')).json();
  assert.equal(collection.id, 'extra');
  assert.ok(collection.links.some(({ href }) => href === gateway + '/features/collections/extra/items?f=json'));
  assert.equal((await (await get('/features/collections/extra/items?f=json')).json()).features.length, 3);
  const catalog = await (await get('/features/collections?f=json')).json();
  assert.deepEqual(catalog.collections.map(({ id }) => id), ['extra']);
  const api = await (await get('/features/openapi?f=json')).json();
  assert.ok(api.paths['/collections/extra/items']);
  assert.ok(!api.paths['/collections/places/items']);
  assert.ok((await (await get(builtInFeatures + '/openapi?f=json')).json()).paths['/collections/places/items']);
  await get('/features/admin', 404);
});

test('provider validation rejects unknown instances, unsupported APIs, and overlapping public roots', async () => {
  const original = await readFile(file, 'utf8');
  const config = parse(original);
  const invalid = join(dirname(file), 'invalid-provider.yaml');
  const publication = config.publications.places;
  const managed = { ...parse(await readFile(await integrationFile('validation'), 'utf8')), image: base };
  const validate = async (draft, message) => {
    await writeFile(invalid, stringify(draft));
    const result = await cli('config', 'validate', invalid);
    assert.equal(result.code, 'INVALID_CONFIG');
    assert.match(result.data.message, message);
  };
  await validate({ ...config, publications: { places: { ...publication, provider: 'unknown' } } }, /unknown provider/);
  await validate({ ...config, publications: { places: { ...publication, protocol: 'tiles' } } }, /Tiles requires/);
  await validate({ ...config, providers: { ...config.providers,
    flat: managed,
    nested: { ...managed, api: { ...managed.api, public_root: '/features/collections' } } } }, /Ambiguous public root/);

  const { protocol, public_root, ...http } = managed.api;
  const nested = { ...managed, api: { ...http, protocols: ['features', 'maps'], public_prefix: 'combined' } };
  for (const [changes, message] of [
    [{ protocols: [] }, /protocols.*fewer than 1/],
    [{ protocols: ['features', 'features'] }, /protocols.*duplicate/],
    [{ protocols: ['mvt'] }, /unsupported by its pygeoapi adapter/],
    [{ protocol, public_root }, /must match exactly one schema/],
    [{ public_prefix: 'account' }, /reserved public prefix/],
    [{ public_prefix: 'pygeoapi' }, /built-in pygeoapi/],
  ]) await validate({ ...config, providers: { ...config.providers, nested: { ...nested, api: { ...nested.api, ...changes } } } }, message);
  await validate({ ...config, publications: { places: { ...publication, provider: 'nested', protocol: 'tiles' } },
    providers: { ...config.providers, nested } }, /protocol unsupported by provider 'nested'/);
  await validate({ ...config, providers: { ...config.providers, nested, combined: { ...nested,
    api: { ...http, protocols: ['tiles'] } } } }, /Duplicate public prefix/);
  await validate({ ...config, providers: { ...config.providers, nested,
    legacy: { ...managed, api: { ...managed.api, public_root: '/combined/old' } } } }, /overlaps an instance prefix/);
  await validate({ ...config, providers: { ...config.providers,
    legacy: { ...managed, api: { ...managed.api, public_root: '/pygeoapi/old' } } } }, /overlaps built-in pygeoapi/);
});

async function createRegistry(t) {
  const port = await availablePort();
  const name = `${project}-registry`;
  await docker('run', '-d', '--rm', '--name', name, '-p', `127.0.0.1:${port}:5000`, registryImage);
  t.after(async () => { await docker('stop', name); });
  const host = `127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 25; attempt++) {
    const response = await fetch(`http://${host}/v2/`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (response?.ok) return host;
    await setTimeout(200);
  }
  throw new Error('Test image registry did not start.');
}

async function pushImage(registry, version, label, invalid = false, extension) {
  const context = await mkdtemp(join(dirname(file), 'provider-image-'));
  const reference = `${registry}/features:${version}`;
  await writeFile(join(context, 'Dockerfile'), `FROM ${base}\nLABEL test.revision=${label}\n` +
    (invalid ? 'RUN mv /venv/bin/gunicorn /venv/bin/gunicorn.disabled\n' : '') + (extension
      ? 'COPY extension.py /tmp/extension.py\nRUN cat /tmp/extension.py >> /pygeoapi/pygeoapi/flask_app.py\n' : ''));
  if (extension) await writeFile(join(context, 'extension.py'), await readFile(join('tests', extension)));
  await docker('build', '-t', reference, context);
  const output = await docker('push', reference);
  const digest = /digest: (sha256:[0-9a-f]{64})/i.exec(output)?.[1];
  assert.ok(digest, output);
  return { reference, digest, pinned: `${registry}/features@${digest}` };
}

test('updating a provider pulls both a new tag and a new digest under one tag, then restores a failed switch', async (t) => {
  const registry = await createRegistry(t);
  const first = await pushImage(registry, 'v1', 'initial');
  const integration = await integrationFile('update', { public_root: '/new-features', base_path: '/engine' });
  const added = await cli('provider', 'add', 'updatable', first.reference, integration, file);
  assert.equal(added.code, 'OK', added.data.message);
  let config = parse(await readFile(file, 'utf8'));
  assert.equal(config.providers.updatable.digest, first.digest);
  config.publications.places.provider = 'updatable';
  const moved = await applyConfig(config);
  assert.deepEqual(moved.publications.find(({ publicationId }) => publicationId === 'places'), {
    publicationId: 'places', previousUrl: `${gateway}${builtInFeatures}/collections/places`,
    newUrl: `${gateway}/new-features/collections/places`, previousAccess: 'public',
    newAccess: 'public', personalGrants: 'preserve',
    targetChanges: ['provider'],
  });
  await get(builtInFeatures + '/collections/places/items?f=json', 404);
  const path = '/new-features/collections/places/items?f=json';
  assert.equal((await (await get(path)).json()).features.length, 3);
  const firstDetails = await service('updatable');
  assert.equal(firstDetails.Config.Image, first.pinned);
  const volume = firstDetails.Mounts.find(({ Destination }) => Destination === '/provider-cache').Name;
  await docker('exec', firstDetails.Id, '/bin/sh', '-ec', 'printf kept > /provider-cache/test-marker');
  const configBeforeUpdates = parse(await readFile(file, 'utf8'));
  const blocked = await cli('provider', 'remove', 'updatable', file);
  assert.equal(blocked.code, 'INVALID_CONFIG');
  assert.deepEqual(blocked.data.publicationIds, ['places']);
  assert.equal((await service('updatable')).Id, firstDetails.Id);

  const second = await pushImage(registry, 'v2', 'new-tag');
  await writeFile(file, stringify({ ...configBeforeUpdates,
    publications: { ...configBeforeUpdates.publications, places: { ...configBeforeUpdates.publications.places, title: 'Draft title' } },
  }));
  const pending = await cli('provider', 'update', 'updatable', file, second.reference);
  assert.equal(pending.code, 'INVALID_CONFIG');
  assert.equal((await service('updatable')).Id, firstDetails.Id);
  await writeFile(file, stringify(configBeforeUpdates));
  const updated = await cli('provider', 'update', 'updatable', file, second.reference);
  assert.equal(updated.code, 'OK', updated.data.message);
  assert.equal((await service('updatable')).Config.Image, second.pinned);
  const third = await pushImage(registry, 'v2', 'same-tag');
  assert.notEqual(third.digest, second.digest);
  const refreshed = await cli('provider', 'update', 'updatable', file);
  assert.equal(refreshed.code, 'OK', refreshed.data.message);
  const thirdDetails = await service('updatable');
  assert.equal(thirdDetails.Config.Image, third.pinned);
  assert.notEqual(thirdDetails.Id, firstDetails.Id);
  assert.equal(await docker('exec', thirdDetails.Id, 'cat', '/provider-cache/test-marker'), 'kept');
  config = parse(await readFile(file, 'utf8'));
  assert.deepEqual(config.publications, configBeforeUpdates.publications);
  assert.deepEqual(config.providers.updatable, { ...configBeforeUpdates.providers.updatable, image: third.reference, digest: third.digest });
  const pinnedYaml = await readFile(file, 'utf8');
  await get(path);

  const broken = await pushImage(registry, 'v2', 'broken', true);
  assert.notEqual(broken.digest, third.digest);
  const failed = await cli('provider', 'update', 'updatable', file);
  assert.equal(failed.code, 'APPLY_FAILED', failed.data.message);
  assert.equal(failed.data.currentVersion, refreshed.data.currentVersion);
  assert.equal(await readFile(file, 'utf8'), pinnedYaml);
  assert.equal((await service('updatable')).Config.Image, third.pinned);
  await get(path);
  const candidate = await cli('config', 'plan', file);
  assert.equal(candidate.code, 'OK');
  assert.deepEqual(candidate.data.services, []);

  await docker('compose', '-p', project, 'down', '--remove-orphans');
  assert.equal(await service('updatable'), null);
  const restarted = await cli('config', 'apply', candidate.data.planId);
  assert.equal(restarted.code, 'OK', restarted.data.message);
  assert.equal((await service('updatable')).Config.Image, third.pinned);
  assert.equal(await docker('exec', (await service('updatable')).Id, 'cat', '/provider-cache/test-marker'), 'kept');
  await get(path);

  const rolledBack = await cli('config', 'plan', '--rollback-to', moved.planId);
  assert.equal(rolledBack.code, 'OK', rolledBack.data.message);
  const applied = await cli('config', 'apply', rolledBack.data.planId);
  assert.equal(applied.code, 'OK', applied.data.message);
  const restored = await service('updatable');
  assert.equal(restored.Config.Image, first.pinned);
  assert.equal(await docker('exec', restored.Id, 'cat', '/provider-cache/test-marker'), 'kept');
  await get(path);
  await docker('restart', restored.Id);
  for (let attempt = 0; attempt < 25; attempt++) {
    if ((await service('updatable')).State.Health.Status === 'healthy') break;
    await setTimeout(300);
  }
  assert.equal((await service('updatable')).Config.Image, first.pinned);
  await get(path);

  config.publications.places.provider = 'file-features';
  await applyConfig(config);
  const removed = await cli('provider', 'remove', 'updatable', file);
  assert.equal(removed.code, 'OK', removed.data.message);
  assert.equal(await service('updatable'), null);
  assert.equal(parse(await readFile(file, 'utf8')).providers.updatable, undefined);
  assert.ok(await docker('volume', 'inspect', volume));
  await get(builtInFeatures + '/collections/places/items?f=json');
  await get(path, 404);
});
