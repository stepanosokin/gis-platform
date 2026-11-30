import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { startMcpAuthorization } from '../dist/mcp-oauth-client.js';
import { auth, register, signIn } from './access-client.mjs';
import { measureGateway } from './acceptance-probe.mjs';
import { assertRasterPixels, rasterColors } from './maps-fixtures.mjs';
import { connectMcp, connectModernMcp } from './mcp-client.mjs';

const filename = process.env.GIS_TEST_CONFIG;
const origin = process.env.GIS_TEST_PUBLIC_URL;
const image = 'geopython/pygeoapi:0.24.0@sha256:a62895f2585ef1fcd1fc97ec35bf13177becc1334a622172a2c5c4d2145b8f0a';
const mapPath = '/maps/collections/control/map';

function yaml() {
  return `schema_version: 1
server: {host: localhost, port: ${new URL(origin).port}}
sources:
  raster: {type: geotiff, path: map-control.tif}
providers:
  maps:
    type: pygeoapi
    image: ${image}
    api: {protocol: maps, scheme: http, port: 80, base_path: /, public_root: /maps, links: canonical, readiness: /openapi}
publications:
  control:
    source: raster
    provider: maps
    protocol: maps
    access: public
    title: Control raster
    description: Four colored quadrants
    extent: [10, 20, 14, 24]
`;
}

function cli(...args) {
  const child = spawnSync(process.execPath, ['dist/cli.js', ...args, '--json'], { encoding: 'utf8' });
  assert.ifError(child.error);
  return { status: child.status, result: JSON.parse(child.stdout) };
}

function docker(...args) {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function apply(config) {
  writeFileSync(filename, config);
  const plan = cli('config', 'plan', filename);
  assert.equal(plan.status, 0, JSON.stringify(plan.result));
  const applied = cli('config', 'apply', plan.result.data.planId);
  assert.equal(applied.status, 0, JSON.stringify(applied.result));
  return plan.result.data;
}

async function get(path, parameters, status = 200, headers = {}) {
  const url = new URL(path, origin);
  url.search = new URLSearchParams(parameters);
  const response = await fetch(url, {
    headers: { Connection: 'close', ...headers },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, status, `${url} ${response.status === status ? '' : await response.text()}`);
  return response;
}

test('public raster is advertised and renders the requested area and pixel dimensions', async () => {
  const plan = apply(yaml());
  assert.equal(plan.newUrl, `${origin}/maps/collections/control`);
  const catalog = await (await get('/maps/collections', { f: 'json' })).json();
  assert.deepEqual(catalog.collections.map(({ id }) => id), ['control']);
  assert.ok(catalog.collections[0].links.some(({ href, type }) => href === `${origin}${mapPath}?f=png` && type === 'image/png'));
  const collection = await (await get('/maps/collections/control', { f: 'json' })).json();
  assert.ok(collection.links.some(({ href, type }) => new URL(href).pathname === mapPath && type === 'image/png'));
  const api = await (await get('/maps/openapi', { f: 'json' })).json();
  assert.equal(api.servers[0].url, `${origin}/maps`);
  assert.ok(api.paths['/collections/control/map'].get.responses['200'].content['image/png']);
  const conformance = await (await get('/maps/conformance', { f: 'json' })).json();
  const spec = 'http://www.opengis.net/spec';
  assert.deepEqual(new Set(conformance.conformsTo), new Set([
    `${spec}/ogcapi-maps-1/1.0/conf/core`, `${spec}/ogcapi-common-2/1.0/conf/collections`,
    ...['core', 'landing-page', 'json', 'html', 'oas30'].map((name) => `${spec}/ogcapi-common-1/1.0/conf/${name}`),
  ]));
  await get('/maps/collections/control/items', {}, 404);
  for (const [bbox, width, height, colors] of [
    ['10,20,14,24', 47, 29, rasterColors],
    ['11,19,15,23', 29, 47, [[255, 0, 0, 255], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]],
  ]) {
    const response = await get(mapPath, { bbox, width, height });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(response.headers.get('content-bbox').split(',').map(Number), bbox.split(',').map(Number));
    assert.equal(response.headers.get('content-crs'), 'http://www.opengis.net/def/crs/OGC/1.3/CRS84');
    await assertRasterPixels(response, width, height, colors, dirname(filename), image);
  }
});

test('MCP returns a default PNG map, actual bounds and a public URL on both versions', async () => {
  apply(yaml());
  const url = `${origin}${mapPath}?f=png&bbox=-180%2C-90%2C180%2C90&width=500&height=300`;
  const expected = { url, media_type: 'image/png', bbox: [-180, -90, 180, 90],
    crs: 'http://www.opengis.net/def/crs/OGC/1.3/CRS84' };
  const original = Buffer.from(await (await fetch(url)).arrayBuffer());
  for (const call of [await connectMcp(origin), connectModernMcp(origin)]) {
    const catalog = await call('tools/call', { name: 'list_publications', arguments: { operation: 'get_map' } });
    assert.deepEqual(catalog.structuredContent.publications.map(({ id }) => id), ['control']);
    const describe = await call('tools/call', { name: 'describe_publication', arguments: { publication_id: 'control' } });
    assert.deepEqual(describe.structuredContent.tools, ['get_map']);
    const result = await call('tools/call', { name: 'get_map', arguments: { publication_id: 'control' } });
    assert.deepEqual(result.structuredContent, expected);
    const image = result.content.find(({ type }) => type === 'image');
    assert.equal(image?.mimeType, expected.media_type);
    assert.deepEqual(Buffer.from(image.data, 'base64'), original);
  }
});

test('map dimensions are bounded and invalid parameters return JSON errors', async () => {
  apply(yaml());
  const api = await (await get('/maps/openapi', { f: 'json' })).json();
  const parameters = api.paths['/collections/control/map'].get.parameters;
  for (const name of ['width', 'height']) {
    const parameter = parameters.find((entry) => entry.name === name);
    assert.equal(parameter.schema.minimum, 1);
    assert.equal(parameter.schema.maximum, 4096);
    assert.match(parameter.description, /8847360/);
  }
  for (const [query, name] of [
    [{ width: '0' }, 'width'],
    [{ height: '4097' }, 'height'],
    [{ width: '4096', height: '2161' }, 'width'],
    [{ height: '-1' }, 'height'],
    [{ width: '1.5' }, 'width'],
    [[['width', '256'], ['width', '257']], 'width'],
    [{ bbox: '10,20,14' }, 'bbox'],
    [{ bbox: '10,20,NaN,24' }, 'bbox'],
    [{ bbox: '14,20,10,24' }, 'bbox'],
    [{ bbox: '10,20,10,24' }, 'bbox'],
    [{ bbox: '10,20,14,91' }, 'bbox'],
    [{ f: 'jpeg' }, 'f'],
  ]) {
    const response = await get(mapPath, query, 400);
    assert.match(response.headers.get('content-type'), /^application\/json/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const error = await response.json();
    assert.equal(error.code, 'InvalidParameterValue');
    assert.ok(error.description.startsWith(name + ' '), JSON.stringify(error));
  }
  for (const [width, height] of [[1, 1], [4096, 2160], [2160, 4096]]) {
    const response = await get(mapPath, { bbox: '10,20,14,24', width, height });
    const png = Buffer.from(await response.arrayBuffer());
    assert.equal(png.readUInt32BE(16), width);
    assert.equal(png.readUInt32BE(20), height);
  }
  const defaultMap = Buffer.from(await (await get(mapPath, {}, 200, { Accept: 'image/png' })).arrayBuffer());
  assert.equal(defaultMap.readUInt32BE(16), 500);
  assert.equal(defaultMap.readUInt32BE(20), 300);
  const pngOnly = await get(mapPath, { bbox: '10,20,14,24', width: 20, height: 20 }, 200,
    { Accept: 'application/json' });
  assert.equal(pngOnly.headers.get('content-type'), 'image/png');
  await pngOnly.arrayBuffer();
});

test('MCP validates 4K dimensions and CRS84 bounds and keeps both orientations', async () => {
  apply(yaml());
  const bbox = [10, 20, 14, 24];
  for (const call of [await connectMcp(origin), connectModernMcp(origin)]) {
    const map = (args) => call('tools/call', { name: 'get_map', arguments: { publication_id: 'control', ...args } });
    for (const [width, height] of [[4096, 2160], [2160, 4096]]) {
      const result = await map({ width, height, bbox });
      const url = new URL(result.structuredContent.url);
      assert.equal(url.pathname, mapPath);
      assert.equal(url.searchParams.get('width'), String(width));
      assert.equal(url.searchParams.get('height'), String(height));
      assert.deepEqual(result.structuredContent.bbox, bbox);
      const original = Buffer.from(await (await fetch(url)).arrayBuffer());
      assert.equal(original.readUInt32BE(16), width);
      assert.equal(original.readUInt32BE(20), height);
    }
    for (const args of [{ width: 4097 }, { width: 4096, height: 2161 }, { bbox: [10, 20, 10, 24] }]) {
      assert.equal((await map(args)).isError, true);
    }
  }
});

function sizedPng(png, size) {
  // Insert a valid ancillary padding chunk just before IEND.
  const tag = Buffer.from('giSp');
  const length = size - png.length - 12;
  assert.ok(length >= 0);
  const chunk = Buffer.alloc(12 + length);
  chunk.writeUInt32BE(length);
  tag.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

test('MCP embeds exactly 2 MiB of PNG and links to the larger original', async (t) => {
  apply(yaml());
  const bbox = [10, 20, 14, 24];
  const png = Buffer.from(await (await get(mapPath, { bbox: bbox.join(','), width: 32, height: 24 })).arrayBuffer());
  const widerPng = Buffer.from(await (await get(mapPath, { bbox: bbox.join(','), width: 33, height: 24 })).arrayBuffer());
  const boundary = 2 * 1024 * 1024;
  const fixture = process.env.COMPOSE_PROJECT_NAME + '-maps-boundary';
  // Use a controlled upstream only for the exact byte counts. Caddy and MCP still handle each request.
  const exact = sizedPng(png, boundary);
  const above = sizedPng(widerPng, boundary + 1);
  writeFileSync(join(dirname(filename), 'map-exact.png'), exact);
  writeFileSync(join(dirname(filename), 'map-above.png'), above);
  const project = process.env.COMPOSE_PROJECT_NAME;
  const provider = docker('compose', '-p', project, 'ps', '-q', 'provider-maps');
  const network = Object.keys(JSON.parse(docker('inspect', provider))[0].NetworkSettings.Networks)[0];
  docker('stop', provider);
  t.after(() => {
    try {
      if (docker('ps', '-aq', '--filter', `name=^${fixture}$`)) docker('rm', '-f', fixture);
    } finally {
      docker('start', provider);
    }
  });
  docker('run', '-d', '--name', fixture, '--network', network, '--network-alias', 'provider-maps',
    '--label', `com.docker.compose.project=${project}`, '--label', 'com.docker.compose.service=maps-boundary',
    '--mount', `type=bind,src=${join(dirname(filename), 'map-exact.png')},dst=/results/map-exact.png,readonly`,
    '--mount', `type=bind,src=${join(dirname(filename), 'map-above.png')},dst=/results/map-above.png,readonly`,
    '--mount', `type=bind,src=${join(process.cwd(), 'tests/maps-provider-fixture.py')},dst=/fixture.py,readonly`,
    '--entrypoint', '/venv/bin/python', image, '/fixture.py');
  for (let attempt = 0; attempt < 40; attempt++) {
    const ready = await fetch(origin + '/maps/collections/control?f=json', { headers: { Connection: 'close' } });
    const status = ready.status;
    await ready.body?.cancel();
    if (status === 200) break;
    assert.ok(attempt < 39, 'Maps boundary fixture did not become available through Caddy');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  for (const call of [await connectMcp(origin), connectModernMcp(origin)]) {
    const map = (width) => call('tools/call', { name: 'get_map',
      arguments: { publication_id: 'control', width, height: 24, bbox } });
    const exactResult = await map(32);
    const reported = exactResult.structuredContent;
    assert.equal(reported.media_type, 'image/png');
    assert.deepEqual(reported.bbox, [10.5, 20.5, 13.5, 23.5]);
    assert.equal(reported.crs, 'http://www.opengis.net/def/crs/OGC/1.3/CRS84');
    const inline = exactResult.content.find(({ type }) => type === 'image');
    assert.ok(Buffer.from(inline.data, 'base64').equals(exact), 'Inline PNG must match the original exactly');
    const large = await map(33);
    assert.equal(large.content.some(({ type }) => type === 'image'), false);
    const original = await fetch(large.structuredContent.url);
    assert.equal(original.status, 200);
    assert.equal(original.headers.get('content-type'), 'image/png');
    assert.ok(Buffer.from(await original.arrayBuffer()).equals(above), 'The link must return the unmodified original');
    assert.equal((await map(34)).isError, true, 'A truncated image must fail');
    assert.equal((await map(35)).isError, true, 'The PNG dimensions must match the requested view');
  }
});

test('maps and features share the gateway while catalog and map access follow each publication', async () => {
  for (const name of ['auth-secret', 'postgres-password']) {
    writeFileSync(join(dirname(filename), name), randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  const privatePath = '/maps/collections/private-map';
  const registeredPath = '/maps/collections/registered-map';
  const config = yaml().replace('providers:', `  projected: {type: cog, path: map-control.cog.tiff, epsg: 3857}
  places: {type: geojson, path: places.geojson}
providers:
  features: {type: pygeoapi}`) + `
  private-map:
    source: projected
    provider: maps
    protocol: maps
    access: private
    title: Private raster
    description: Projected COG
    extent: [10, 20, 14, 24]
  registered-map:
    source: projected
    provider: maps
    protocol: maps
    access: registered
    title: Registered raster
    description: Projected COG
    extent: [10, 20, 14, 24]
  places:
    source: places
    provider: features
    protocol: features
    access: public
    title: Places
    description: GeoJSON features
    extent: [30, 50, 40, 60]
auth:
  mode: development
  secret_file: auth-secret
  postgres_password_file: postgres-password
  mailpit_port: ${new URL(process.env.GIS_TEST_MAILPIT).port}
  cli:
    port: ${process.env.GIS_ADMIN_PORT}
    ca_file: ca.pem
    cert_file: server.pem
    key_file: server-key.pem
    operators:
      operator: [access-write]
`;
  writeFileSync(join(dirname(filename), 'places.geojson'), readFileSync('examples/places.geojson'));
  const plan = apply(config);
  assert.ok(plan.services.includes('pygeoapi') && plan.services.includes('provider-maps'), JSON.stringify(plan));
  await (await get('/pygeoapi/features/collections/places/items', { f: 'json' })).json();
  const query = { bbox: '10.25,20.25,13.75,23.75', width: 128, height: 64 };
  const catalog = async (headers) => (await (await get('/maps/collections', { f: 'json' }, 200, headers)).json())
    .collections.map(({ id }) => id);
  const apiPaths = async (headers) => (await (await get('/maps/openapi', { f: 'json' }, 200, headers)).json()).paths;
  assert.deepEqual(await catalog(), ['control']);
  assert.equal((await apiPaths())['/collections/private-map/map'], undefined);
  await get(privatePath, { f: 'json' }, 401);
  await get(privatePath + '/map', { width: 0 }, 401);
  await get(registeredPath + '/map', query, 401);

  const email = 'maps-reader@example.test';
  const password = 'maps-reader-password-123';
  await register(email, password);
  const cookie = await signIn(email, password);
  assert.deepEqual(await catalog({ Cookie: cookie }), ['control', 'registered-map']);
  const registeredMap = await get(registeredPath + '/map', query, 200, { Cookie: cookie });
  await assertRasterPixels(registeredMap, 128, 64, rasterColors, dirname(filename), image);
  await get(privatePath + '/map', query, 403, { Cookie: cookie });

  const grant = cli('access', 'grant', 'private-map', '--email', email);
  assert.equal(grant.status, 0, JSON.stringify(grant.result));
  const token = await auth('tokens/create', { name: 'Maps' }, cookie);
  assert.equal(token.status, 201);
  const { secret } = await token.json();
  const bearer = { Authorization: `Bearer ${secret}` };
  assert.deepEqual(await catalog(bearer), ['control', 'private-map', 'registered-map']);
  const paths = await apiPaths(bearer);
  assert.deepEqual(paths['/collections/private-map/map'].get.security, [{ session: [] }, { bearer: [] }]);
  const actual = await get(privatePath + '/map', query, 200, bearer);
  assert.equal(actual.headers.get('content-type'), 'image/png');
  await actual.arrayBuffer();
  const flow = await startMcpAuthorization(origin + '/mcp', 'http://127.0.0.1:8765/callback');
  const consent = new URL(flow.authorizationUrl);
  consent.searchParams.set('decision', 'allow');
  const authorization = await fetch(origin + consent.pathname, { method: 'POST', body: consent.searchParams,
    headers: { Cookie: cookie, Origin: origin, Connection: 'close' }, redirect: 'manual' });
  assert.equal(authorization.status, 303);
  const OAuth = await flow.exchange(authorization.headers.get('Location'));
  const mcpHeaders = { Authorization: `Bearer ${OAuth.access_token}` };
  const clients = [await connectMcp(origin, mcpHeaders), connectModernMcp(origin, mcpHeaders)];
  const map = (call, publication_id) => call('tools/call', { name: 'get_map',
    arguments: { publication_id, bbox: query.bbox.split(',').map(Number), width: query.width, height: query.height } });
  for (const call of clients) {
    const privateMap = await map(call, 'private-map');
    assert.equal(privateMap.structuredContent.media_type, 'image/png');
    const url = new URL(privateMap.structuredContent.url);
    assert.equal(url.pathname, privatePath + '/map');
    assert.deepEqual([...url.searchParams.keys()].sort(), ['bbox', 'f', 'height', 'width']);
    await get(url.pathname, url.searchParams, 401);
    await (await get(url.pathname, url.searchParams, 200, bearer)).arrayBuffer();
  }
  const revoke = cli('access', 'revoke', 'private-map', '--email', email);
  assert.equal(revoke.status, 0, JSON.stringify(revoke.result));
  await get(privatePath + '/map', query, 403, bearer);
  for (const call of clients) {
    const denied = await map(call, 'private-map');
    assert.equal(denied.isError, true);
    assert.deepEqual(denied, await map(call, 'unknown-map'));
  }
  measureGateway('maps-features', [
    { path: '/pygeoapi/features/collections/places/items?f=json', features: 3 },
    { path: `${mapPath}?bbox=10,20,14,24&width=500&height=300`, png: [500, 300] },
    { path: `${mapPath}?bbox=10,20,14,24&width=2048&height=2048`, png: [2048, 2048] },
  ], origin);
});

test('applying an unreadable raster leaves the active publication available', async () => {
  apply(yaml());
  writeFileSync(join(dirname(filename), 'invalid.tif'), 'This is not a TIFF');
  writeFileSync(filename, yaml().replace('map-control.tif', 'invalid.tif'));
  const plan = cli('config', 'plan', filename);
  assert.equal(plan.status, 0, JSON.stringify(plan.result));
  const applied = cli('config', 'apply', plan.result.data.planId);
  assert.equal(applied.status, 6, JSON.stringify(applied.result));
  assert.match(applied.result.data.message, /control.*raster/i);
  const image = await get(mapPath, { bbox: '10,20,14,24', width: 80, height: 30 });
  assert.equal(image.headers.get('content-type'), 'image/png');
});

test('config validate rejects invalid Maps sources, provider protocols and extents', () => {
  for (const [before, after, message] of [
    ['type: geotiff, path: map-control.tif', 'type: geojson, path: places.geojson', /unsupported by protocol 'maps'/],
    ['api: {protocol: maps', 'api: {protocol: features', /unsupported by provider 'maps'/],
    ['public_root: /maps', 'public_root: /other', /requires public_root \/maps/],
    ['[10, 20, 14, 24]', '[10, 20, 10, 24]', /invalid extent/],
    ['[10, 20, 14, 24]', '[10, 20, 14, 91]', /extent\/3/],
  ]) {
    writeFileSync(filename, yaml().replace(before, after));
    const validation = cli('config', 'validate', filename);
    assert.equal(validation.status, 2, JSON.stringify(validation.result));
    assert.match(validation.result.data.message, message);
  }
});
