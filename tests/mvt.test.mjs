import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { stringify } from 'yaml';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader, PbfWriter } from 'pbf';
import { auth, register, signIn } from './access-client.mjs';
import { connectMcp, connectModernMcp } from './mcp-client.mjs';
import { startMcpAuthorization } from '../dist/mcp-oauth-client.js';
import { mapLibreBrowserOptions, renderMapLibre } from './maplibre-browser.mjs';
import { inspectLocalWebMap } from './local-web-map-browser.mjs';
import { renderMvt } from './mvt-browser.mjs';
import { solidPng, writeMbtiles } from './raster-tile-fixtures.mjs';

const filename = process.env.GIS_TEST_CONFIG;
const gateway = process.env.GIS_TEST_PUBLIC_URL;
const project = process.env.COMPOSE_PROJECT_NAME;
const database = `${project}-external-postgis`;
const otherDatabase = `${project}-other-postgis`;
const martin = 'ghcr.io/maplibre/martin:1.16.1@sha256:59902019bf9038926ff0c71174237d6852e64c457830a6349abe7090be8818ca';

function command(executable, args, input) {
  const result = spawnSync(executable, args, { input, encoding: 'utf8', windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
}

function docker(...args) {
  return command('docker', args);
}

function martinContainer() {
  return docker('ps', '-q', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=provider-martin-east');
}

async function waitForDatabase(container = database) {
  for (let attempt = 0; ; attempt++) {
    const ready = spawnSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
      { encoding: 'utf8', windowsHide: true });
    if (ready.status === 0) return;
    assert.ok(attempt < 40, ready.stdout || ready.stderr);
    await setTimeout(500);
  }
}

function sql(statement, container = database) {
  return command('docker', ['exec', '-i', container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres'], statement);
}

// Move deadlines in the disposable fixture. Observe expiry through the gateway or Chrome.
function moveWebMapFixtureDeadlines(statement) {
  const container = docker('ps', '-q', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=postgres');
  assert.ok(container);
  command('docker', ['exec', '-i', container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
    '-U', 'gis', '-d', 'gis'], statement);
}

function cli(...args) {
  return JSON.parse(command(process.execPath, ['dist/cli.js', ...args, '--json'])).data;
}

function invalidConfig(message) {
  const result = spawnSync(process.execPath, ['dist/cli.js', 'config', 'validate', filename, '--json'],
    { encoding: 'utf8', windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stdout);
  assert.match(JSON.parse(result.stdout).data.message, message);
}

async function request(path, expected = 200, options) {
  const response = await fetch(gateway + path, {
    ...options, headers: { Connection: 'close', ...options?.headers }, signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, expected, `${path}: ${response.status}`);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response;
}

function preflight(origin) {
  return { method: 'OPTIONS', headers: {
    Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization',
  } };
}

async function waitForPort(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

function testGlyphs() {
  const writer = new PbfWriter();
  writer.writeMessage(1, (_, stack) => {
    stack.writeStringField(1, 'Test Sans,Test Fallback');
    stack.writeStringField(2, '0-255');
    stack.writeMessage(3, (_, glyph) => {
      glyph.writeVarintField(1, 'X'.codePointAt(0));
      glyph.writeBytesField(2, Buffer.alloc(14 * 14, 240));
      glyph.writeVarintField(3, 8);
      glyph.writeVarintField(4, 8);
      glyph.writeSVarintField(5, 0);
      glyph.writeSVarintField(6, 8);
      glyph.writeVarintField(7, 8);
    }, null);
  }, null);
  return writer.finish();
}

async function features(path, publication, options) {
  const tile = await request(path, 200, options);
  assert.match(tile.headers.get('content-type'), /(?:application\/vnd\.mapbox-vector-tile|application\/x-protobuf)/);
  const { layers } = new VectorTile(new PbfReader(new Uint8Array(await tile.arrayBuffer())));
  const layer = layers[publication];
  assert.equal(layer.version, 2);
  return Array.from({ length: layer.length }, (_, i) => layer.feature(i));
}

test('Martin publishes explicit PostGIS sources through canonical gateway URLs', async (t) => {
  const network = `${project}_default`;
  docker('network', 'create', '--label', `com.docker.compose.project=${project}`,
    '--label', 'com.docker.compose.network=default', network);
  const started = [];
  t.after(() => {
    try {
      if (started.length) docker('rm', '-f', '-v', ...started);
    } finally {
      docker('compose', '-p', project, '-f', 'compose.yaml', '-f', 'compose.auth.yaml', '-f', 'compose.mailpit.yaml',
        'down', '--remove-orphans', '--volumes');
    }
  });
  const adminFile = join(dirname(filename), 'db-password');
  const readerFile = join(dirname(filename), 'reader-password');
  const readerPassword = randomBytes(24).toString('hex') + ':@/%$';
  await writeFile(adminFile, randomBytes(24).toString('hex'), { mode: 0o600 });
  await writeFile(readerFile, readerPassword + '\n', { mode: 0o600 });
  const authFiles = {};
  for (const name of ['secret_file', 'postgres_password_file']) {
    authFiles[name] = join(dirname(filename), `auth-${name}`);
    await writeFile(authFiles[name], randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  const browserServer = createServer();
  const browserPort = await waitForPort(browserServer);
  await new Promise((resolve) => browserServer.close(resolve));
  const browserOrigin = `http://127.0.0.1:${browserPort}`;
  for (const [container, alias] of [[database, 'external-postgis'], [otherDatabase, 'other-postgis']]) {
    docker('run', '-d', '--name', container, '--network', network, '--network-alias', alias,
      '-p', '127.0.0.1::5432',
      '--mount', `type=bind,src=${adminFile},dst=/run/secrets/password,readonly`,
      '-e', 'POSTGRES_PASSWORD_FILE=/run/secrets/password',
      'postgis/postgis:18-3.6@sha256:4a43e3c3e5d55b9208240fc71db543b79c638766280c625a425bd0a2390989c4');
    started.push(container);
  }
  await Promise.all(started.map(waitForDatabase));
  const setup = `
    CREATE ROLE gis_reader LOGIN PASSWORD '${readerPassword}';
    CREATE SCHEMA gis;
    CREATE TABLE gis.observations (id text PRIMARY KEY, label text NOT NULL, geom geometry(Point, 4326) NOT NULL);
    CREATE VIEW gis."Published observations" AS
      SELECT *, current_setting('transaction_read_only') AS connection_mode FROM gis.observations;
    CREATE VIEW gis.unlisted AS SELECT * FROM gis.observations;
    GRANT USAGE ON SCHEMA gis TO gis_reader;
    GRANT SELECT ON gis."Published observations", gis.unlisted TO gis_reader;
    COMMENT ON VIEW gis."Published observations" IS '{"tiles":["http://example.invalid/hidden/{z}/{x}/{y}"]}';
    INSERT INTO gis.observations VALUES ('row-1', 'Greenwich', ST_SetSRID(ST_MakePoint(1, 1), 4326));
  `;
  sql(setup);
  sql(setup + "UPDATE gis.observations SET label = 'Independent PostGIS';", otherDatabase);
  const publication = { provider: 'martin-east', source: 'observations', protocol: 'mvt', access: 'public',
    title: 'Observations', description: 'Known PostGIS points', extent: [-180, -85, 180, 85],
    mvt_properties: ['label', 'connection_mode'],
    freshness: { max_delay_seconds: 0 } };
  const platform = {
    schema_version: 1,
    server: { host: 'localhost', port: Number(new URL(gateway).port) },
    cors: { allowed_origins: [browserOrigin, 'https://maps.example.test', 'http://[::1]:5173'] },
    auth: { mode: 'development', mailpit_port: Number(new URL(process.env.GIS_TEST_MAILPIT).port), ...authFiles,
      cli: { port: Number(process.env.GIS_ADMIN_PORT), ca_file: 'ca.pem', cert_file: 'server.pem',
        key_file: 'server-key.pem', operators: { operator: ['access-write', 'diagnostics'] } } },
    postgis_connections: {
      live: { host: 'external-postgis', database: 'postgres', user: 'gis_reader', password_file: readerFile },
    },
    sources: { observations: { type: 'postgis', connection: 'live', schema: 'gis', relation: 'Published observations', id_field: 'id',
      geometry_field: 'geom', max_lag_seconds: 0 }, control: { type: 'geojson', path: join(process.cwd(), 'examples', 'places.geojson') } },
    providers: { 'control-features': { type: 'pygeoapi' }, 'martin-east': {
      type: 'martin', image: martin,
      api: { protocol: 'mvt', scheme: 'http', port: 3000, base_path: '/', public_root: '/mvt',
        links: 'canonical', readiness: '/health' },
    } },
    publications: { observations: publication, 'observations-copy': { ...publication, access: 'registered',
      title: 'Registered observations' },
      'observations-hidden': { ...publication, access: 'private', title: 'Title unavailable to this reader' },
      control: { protocol: 'features', provider: 'control-features', source: 'control', access: 'public',
        title: 'Control', description: 'Independent file source', extent: [-180, -85, 180, 85] } },
  };
  await writeFile(filename, stringify(platform));
  cli('config', 'validate', filename);
  const plan = cli('config', 'plan', filename);
  assert.equal(plan.newUrl, gateway + '/mvt/observations');
  cli('config', 'apply', plan.planId);

  const tilejson = await (await request('/mvt/observations?example=ignored', 200, {
    headers: { 'X-Rewrite-URL': 'http://example.invalid/', Forwarded: 'host=example.invalid;proto=https' },
  })).json();
  assert.deepEqual(tilejson.tiles, [gateway + '/mvt/observations/{z}/{x}/{y}']);
  assert.equal(tilejson.scheme ?? 'xyz', 'xyz');
  assert.equal(tilejson.vector_layers[0].id, 'observations');
  const published = await features('/mvt/observations/1/1/0', 'observations');
  assert.equal(published.length, 1);
  assert.deepEqual({ ...published[0].properties }, { id: 'row-1', label: 'Greenwich', connection_mode: 'on' });
  const point = published[0].toGeoJSON(1, 0, 1).geometry.coordinates;
  assert.ok(Math.abs(point[0] - 1) < 0.05 && Math.abs(point[1] - 1) < 0.05);
  for (const path of ['/mvt', '/mvt/health', '/mvt/catalog', '/mvt/unlisted', '/mvt/unlisted/1/1/0',
    '/mvt/observations,observations-copy', '/mvt/observations%2Cobservations-copy/1/1/0',
    '/mvt/observations/1/1/0/extra', '/mvt/observations/1/1/0.png']) {
    const response = await fetch(gateway + path, { headers: { Connection: 'close' } });
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
  const id = martinContainer();
  assert.ok(id);
  assert.deepEqual(JSON.parse(docker('inspect', '--format', '{{json .HostConfig.PortBindings}}', id)) ?? {}, {});

  await t.test('local web maps request independent confirmation codes through the gateway', async () => {
    const start = (publication_ids = 'observations-copy,unavailable') => request('/mcp/web-map/v1/device', 200, {
      method: 'POST', headers: { Origin: 'null' },
      body: new URLSearchParams({ publication_ids }),
    });
    const first = await start();
    assert.equal(first.headers.get('access-control-allow-origin'), 'null');
    assert.equal(first.headers.has('access-control-allow-credentials'), false);
    const one = await first.json();
    const two = await (await start()).json();
    assert.match(one.user_code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.notEqual(one.user_code, two.user_code);
    assert.notEqual(one.device_code, two.device_code);
    const verification = new URL(one.verification_uri_complete);
    assert.equal(verification.origin, gateway);
    assert.ok(!verification.href.includes(one.device_code));
    const response = await request(verification.pathname + verification.search);
    const login = await response.text();
    assert.match(login, /\/api\/auth\/sign-in\/email/);
    assert.ok(!login.includes(one.device_code));
    const email = 'device-flow-reader@example.test';
    const password = randomBytes(24).toString('hex');
    await register(email, password);
    const cookie = await signIn(email, password);
    await request('/mvt/observations-copy', 401, { headers: { Cookie: cookie, Origin: 'null' } });
    const pageFor = async (url, session = cookie) => (await request(url.pathname + url.search, 200,
      { headers: { Cookie: session } })).text();
    const consent = await pageFor(verification);
    assert.ok(consent.includes(one.user_code));
    assert.match(consent, /<li>Registered observations<\/li>/);
    assert.doesNotMatch(consent, /name="publications" value="[^"]*unavailable/);
    const formFor = (page) => {
      const body = new URLSearchParams([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)]
        .map(([, name, value]) => [name, value]));
      body.set('decision', 'allow');
      return body;
    };
    const approve = formFor(consent);
    await request(verification.pathname, 403, { method: 'POST', body: approve,
      headers: { Cookie: cookie, Origin: 'null' } });
    await request(verification.pathname, 200, { method: 'POST', body: approve,
      headers: { Cookie: cookie, Origin: gateway } });
    await request(verification.pathname, 404, { method: 'POST', body: approve,
      headers: { Cookie: cookie, Origin: gateway } });
    await setTimeout(one.interval * 1000);
    const poll = (device_code, expected) => request('/mcp/web-map/v1/token', expected, {
      method: 'POST', headers: { Origin: 'null' },
      body: new URLSearchParams({ device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
    });
    const granted = await (await poll(one.device_code, 200)).json();
    assert.deepEqual(granted.publication_ids, ['observations-copy']);
    assert.ok(granted.expires_in <= 300);
    assert.equal((await (await poll(two.device_code, 400)).json()).error, 'authorization_pending');
    assert.equal((await (await poll(one.device_code, 400)).json()).error, 'expired_token');
    const headers = { Authorization: 'Bearer ' + granted.access_token, Origin: 'null' };
    const descriptor = await request('/mcp/web-map/v1/publications/observations-copy', 200, { headers });
    assert.equal((await descriptor.json()).id, 'observations-copy');
    await request('/mvt/observations-copy', 200, { headers });
    await request('/api/auth/tokens', 401, { headers });
    cli('access', 'grant', 'observations-hidden', '--email', email);
    await request('/mvt/observations-hidden', 200, { headers: { Cookie: cookie, Origin: gateway } });
    await request('/mvt/observations-hidden', 401, { headers });
    await request('/mcp/web-map/v1/publications/observations-hidden', 404, { headers });
    const refresh = (refresh_token, expected, refresh_nonce = randomUUID()) => request('/mcp/web-map/v1/token', expected, {
      method: 'POST', headers: { Origin: 'null' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token, refresh_nonce }),
    });
    assert.ok(granted.refresh_token, 'consent returns a renewal credential along with the read token');
    assert.ok(granted.grant_expires_in > granted.expires_in);
    const operation = randomUUID();
    const [refreshed, retried] = await Promise.all(
      [operation, operation].map(async (nonce) => (await refresh(granted.refresh_token, 200, nonce)).json()));
    assert.equal(retried.access_token, refreshed.access_token);
    assert.equal(retried.refresh_token, refreshed.refresh_token);
    assert.deepEqual(refreshed.publication_ids, granted.publication_ids);
    assert.notEqual(refreshed.access_token, granted.access_token);
    assert.notEqual(refreshed.refresh_token, granted.refresh_token);
    const renewedHeaders = { Authorization: 'Bearer ' + refreshed.access_token, Origin: 'null' };
    await request('/mvt/observations-copy', 200, { headers: renewedHeaders });
    await request('/mvt/observations-copy', 200, { headers });
    await request('/mvt/observations-hidden', 401, { headers: renewedHeaders });
    moveWebMapFixtureDeadlines("UPDATE web_map_grant SET access_expires_at = now() - interval '1 second', " +
      "previous_access_expires_at = now() - interval '1 second' WHERE approved = ARRAY['observations-copy'];");
    await request('/mvt/observations-copy', 401, { headers: renewedHeaders });
    const afterExpiry = await (await refresh(refreshed.refresh_token, 200)).json();
    const afterExpiryHeaders = { Authorization: 'Bearer ' + afterExpiry.access_token, Origin: 'null' };
    await request('/mvt/observations-copy', 200, { headers: afterExpiryHeaders });
    const scoped = await (await start('observations-hidden')).json();
    const site = new URL(scoped.verification_uri_complete);
    await request(site.pathname, 200, { method: 'POST', body: formFor(await pageFor(site)),
      headers: { Cookie: cookie, Origin: gateway } });
    await setTimeout(scoped.interval * 1000);
    const permit = await (await poll(scoped.device_code, 200)).json();
    const scopedHeaders = { Authorization: 'Bearer ' + permit.access_token, Origin: 'null' };
    await request('/mvt/observations-hidden', 200, { headers: scopedHeaders });
    cli('access', 'revoke', 'observations-hidden', '--email', email);
    await request('/mvt/observations-hidden', 403, { headers: scopedHeaders });
    await request('/mcp/web-map/v1/publications/observations-hidden', 404, { headers: scopedHeaders });
    moveWebMapFixtureDeadlines("UPDATE web_map_grant SET grant_expires_at = now() - interval '1 second' " +
      "WHERE approved = ARRAY['observations-hidden'];");
    assert.equal((await (await refresh(permit.refresh_token, 400)).json()).error, 'invalid_grant');
    await request('/mvt/observations-hidden', 401, { headers: scopedHeaders });
    cli('users', 'block', '--email', email);
    cli('users', 'unblock', '--email', email);
    await request('/mvt/observations-copy', 401, { headers: afterExpiryHeaders });
    assert.equal((await (await refresh(afterExpiry.refresh_token, 400)).json()).error, 'invalid_grant');
    const freshCookie = await signIn(email, password);
    const fresh = await (await start('observations-copy')).json();
    const freshPage = new URL(fresh.verification_uri_complete);
    await request(freshPage.pathname, 200, { method: 'POST', body: formFor(await pageFor(freshPage, freshCookie)),
      headers: { Cookie: freshCookie, Origin: gateway } });
    await setTimeout(fresh.interval * 1000);
    const freshPermit = await (await poll(fresh.device_code, 200)).json();
    const freshHeaders = { Authorization: 'Bearer ' + freshPermit.access_token, Origin: 'null' };
    await request('/mvt/observations-copy', 200, { headers: freshHeaders });
    const rotated = await (await refresh(freshPermit.refresh_token, 200)).json();
    const changed = await auth('change-password', { currentPassword: password, newPassword: randomBytes(24).toString('hex') },
      freshCookie);
    assert.equal(changed.status, 200);
    await request('/mvt/observations-copy', 401, { headers: freshHeaders });
    assert.equal((await (await refresh(rotated.refresh_token, 400)).json()).error, 'invalid_grant');
  });

  await t.test('MCP returns the official web map template without credentials', async (t) => {
    const client = connectModernMcp(gateway, undefined, 30_000);
    const listing = await client('tools/list');
    assert.ok(listing.tools.some(({ name }) => name === 'get_web_map_template'));
    const call = (publication_ids) => client('tools/call', { name: 'get_web_map_template',
      arguments: { publication_ids, center: [1, 1], zoom: 5 } });
    const { isError, content } = await call(['observations']);
    assert.notEqual(isError, true);
    assert.equal(content[0].type, 'text');
    const html = content[0].text;
    assert.match(html, /^<!doctype html>/i);
    const description = JSON.parse(html.match(/<script type="application\/json" id="gis-web-map">([^<]+)<\/script>/)[1]);
    assert.deepEqual(description, { version: 1, gateway, publication_ids: ['observations'], center: [1, 1], zoom: 5 });
    assert.ok(html.includes(`src="${gateway}/mcp/web-map/v1/map.js"`));
    assert.doesNotMatch(html, /authorization|bearer|token/i);
    const legacy = await connectMcp(gateway, undefined, 30_000);
    const legacyTemplate = await legacy('tools/call', { name: 'get_web_map_template',
      arguments: { publication_ids: ['observations'], center: [1, 1], zoom: 5 } });
    assert.equal(legacyTemplate.content[0].text, html);
    const forbidden = await call(['observations-copy']);
    assert.equal(forbidden.isError, true);
    await t.test('Chrome renders the public layer without a configured style', mapLibreBrowserOptions, async () => {
      const evidence = await inspectLocalWebMap({ html, gateway, results: dirname(filename),
        name: 'public-web-map-default-style', color: [24, 122, 128] });
      assert.equal(evidence.protocol, 'file:');
      assert.equal(evidence.rendered, true, 'the point appears with the standard style');
      const origins = new Set(evidence.responses.map(({ path }) => path));
      assert.ok(origins.has('/mvt/observations'));
      assert.ok(!origins.has('/mvt/observations/style.json'));
    });
  });

  await t.test('MCP returns canonical Martin TileJSON and addresses XYZ tiles on both versions', async () => {
    const clients = [await connectMcp(gateway, undefined, 30_000), connectModernMcp(gateway, undefined, 30_000)];
    const url = gateway + '/mvt/observations';
    const observations = (name, args = {}) => ({ name, arguments: { publication_id: 'observations', ...args } });
    const expectedTileJson = await (await request('/mvt/observations')).json();
    const knownFeature = (await features('/mvt/observations/1/1/0', 'observations'))[0];
    assert.equal(knownFeature.properties.id, 'row-1');
    for (const client of clients) {
      const call = (name, args) => client('tools/call', observations(name, args));
      const description = await call('describe_publication');
      assert.deepEqual(description.structuredContent.tools, ['get_tilejson', 'get_xyz_tile']);
      const catalog = await client('tools/call', { name: 'list_publications', arguments: { operation: 'get_tilejson' } });
      assert.deepEqual(catalog.structuredContent.publications.map(({ id }) => id), ['observations']);
      const { structuredContent: document } = await call('get_tilejson');
      assert.equal(document.url, url);
      assert.deepEqual(document.tilejson.tiles, [url + '/{z}/{x}/{y}']);
      assert.deepEqual(document.tilejson.vector_layers, expectedTileJson.vector_layers);
      const tile = await call('get_xyz_tile', { z: 1, x: 1, y: 0 });
      assert.equal(tile.structuredContent.url, url + '/1/1/0');
      assert.match(tile.structuredContent.media_type, /^application\/(vnd\.mapbox-vector-tile|x-protobuf)$/);
      assert.equal(tile.structuredContent.empty, false);
      const empty = await call('get_xyz_tile', { z: 2, x: 0, y: 1 });
      assert.equal(empty.structuredContent.url, url + '/2/0/1');
      assert.equal(empty.structuredContent.empty, true);
      for (const [name, values] of [['z', { z: -1 }], ['z', { z: 100 }], ['x', { x: 2 }],
        ['y', { y: 0.5 }], ['y', { y: -1 }], ['x', { z: 33, x: 4294967296 }], ['y', { z: 33, y: 4294967296 }]]) {
        const invalid = await call('get_xyz_tile', { z: 1, x: 0, y: 0, ...values });
        assert.equal(invalid.isError, true);
        assert.match(invalid.content[0].text, new RegExp(`\\b${name}\\b`));
      }
    }
    docker('stop', database);
    try {
      for (const client of clients) {
        for (const call of [observations('get_tilejson'), observations('get_xyz_tile', { z: 1, x: 1, y: 0 })]) {
          const unavailable = await client('tools/call', call);
          assert.equal(unavailable.isError, true);
          assert.match(unavailable.content[0].text, /HTTP 503/);
        }
      }
    } finally {
      docker('start', database);
      await waitForDatabase();
    }
  });

  await t.test('an authorized MapLibre origin can read both linked requests', async (t) => {
    const hidden = '/mvt/observations-copy';
    const tile = hidden + '/1/1/0';
    await request(hidden, 401);
    await request(tile, 401);
    const preflight = await request(tile, 204, { method: 'OPTIONS', headers: {
      Origin: browserOrigin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization',
    } });
    assert.equal(preflight.headers.get('access-control-allow-origin'), browserOrigin);
    assert.match(preflight.headers.get('access-control-allow-headers'), /authorization/i);
    assert.equal(await preflight.text(), '');
    const ipv6 = 'http://[::1]:5173';
    const local = await request(tile, 204, { method: 'OPTIONS', headers: {
      Origin: ipv6, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization',
    } });
    assert.equal(local.headers.get('access-control-allow-origin'), ipv6);
    const denied = await request(tile, 401, { headers: { Origin: 'http://example.invalid' } });
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
    const email = 'mvt-reader@example.test';
    const password = randomBytes(24).toString('hex');
    await register(email, password);
    const cookie = await signIn(email, password);
    const token = await auth('tokens/create', { name: 'MVT' }, cookie);
    assert.equal(token.status, 201);
    const { secret } = await token.json();
    const headers = { Origin: browserOrigin, Authorization: `Bearer ${secret}` };
    const metadata = await request(hidden, 200, { headers: { ...headers, Accept: 'application/json' } });
    assert.equal(metadata.headers.get('access-control-allow-origin'), browserOrigin);
    assert.deepEqual((await metadata.json()).tiles, [gateway + hidden + '/{z}/{x}/{y}']);
    assert.equal((await features(tile, 'observations-copy', { headers }))[0].properties.label, 'Greenwich');
    await t.test('MapLibre GL JS renders the updated feature after COMMIT', mapLibreBrowserOptions, async () => {
      await renderMvt({ origin: browserOrigin, source: gateway + hidden, layer: 'observations-copy', secret,
        results: dirname(filename), afterFirstRender: () => {
          sql("BEGIN; UPDATE gis.observations SET label = 'Greenwich after COMMIT' WHERE id = 'row-1'; COMMIT;");
        } });
    });
  });

  await t.test('a configured MapLibre style uses the canonical TileJSON URL', async () => {
    const stylePath = '/mvt/observations/style.json';
    await request(stylePath, 404);
    const file = join(dirname(filename), 'observations-style.json');
    const original = {
      version: 8, name: 'Original observations',
      sources: { points: { type: 'vector', url: './' } },
      layers: [{ id: 'points', type: 'circle', source: 'points', 'source-layer': 'observations' }],
    };
    await writeFile(file, JSON.stringify(original));
    const { cors, ...defaultPlatform } = platform;
    await writeFile(filename, stringify({
      ...defaultPlatform, publications: { ...platform.publications,
        observations: { ...publication, maplibre: { style_file: 'observations-style.json' } } },
    }));
    cli('config', 'validate', filename);
    const originalPlan = cli('config', 'plan', filename);
    await writeFile(file, JSON.stringify({ ...original, name: 'Updated observations' }));
    cli('config', 'apply', originalPlan.planId);
    const style = await (await request(stylePath)).json();
    assert.equal(style.name, 'Original observations');
    assert.equal(style.sources.points.url, gateway + '/mvt/observations');
    const allowed = await request(stylePath, 204, preflight(gateway));
    assert.equal(allowed.headers.get('access-control-allow-origin'), gateway);
    assert.equal(await allowed.text(), '');
    const denied = await request(stylePath, 404, preflight(browserOrigin));
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
    const access = docker('ps', '-q', '--filter', `label=com.docker.compose.project=${project}`,
      '--filter', 'label=com.docker.compose.service=access');
    assert.ok(access);
    docker('stop', access);
    try {
      assert.equal((await (await request(stylePath)).json()).name, 'Original observations');
    } finally {
      docker('start', access);
    }
    const update = cli('config', 'plan', filename);
    assert.deepEqual(update.changed, ['observations']);
    cli('config', 'apply', update.planId);
    assert.equal((await (await request(stylePath)).json()).name, 'Updated observations');
    cli('config', 'apply', cli('config', 'plan', '--rollback-to', originalPlan.planId).planId);
    assert.equal((await (await request(stylePath)).json()).name, 'Original observations');

    await writeFile(file, JSON.stringify({
      ...original, sources: { points: { type: 'vector', url: 'https://other.example.test/tiles' } },
    }));
    invalidConfig(/TileJSON URLs must reference this publication/);
    await writeFile(file, JSON.stringify(original));
    await writeFile(filename, stringify({
      ...platform, publications: { ...platform.publications,
        observations: { ...publication, maplibre: { style_file: 'observations-style.json',
          resources: { 'Fonts/first.pbf': 'first.pbf', 'fonts/second.pbf': 'second.pbf' } } },
      },
    }));
    invalidConfig(/resource paths .* differ only in case/);
    await writeFile(filename, stringify({
      ...platform, publications: { ...platform.publications,
        con: { ...publication, maplibre: { style_file: 'observations-style.json' } },
      },
    }));
    invalidConfig(/publication ID usable as a file name/);
    cli('config', 'apply', cli('config', 'plan', '--rollback-to', plan.planId).planId);
    await request(stylePath, 404);
  });

  await t.test('the gateway protects every MapLibre style request and checks current grants and tokens', async (t) => {
    const id = 'styled-observations';
    const root = `/mvt/${id}`;
    const style = {
      version: 8,
      sprite: './resources/markers',
      glyphs: 'resources/fonts/{fontstack}/{range}.pbf',
      sources: {
        points: { type: 'vector', url: './' },
        related: { type: 'geojson', data: 'resources/reference.geojson' },
      },
      layers: [
        { id: 'observations', type: 'symbol', source: 'points', 'source-layer': id,
          layout: { 'icon-image': 'marker', 'icon-allow-overlap': true } },
        { id: 'labels', type: 'symbol', source: 'related',
          layout: { 'text-field': 'X', 'text-font': ['Test Sans', 'Test Fallback'], 'text-allow-overlap': true } },
        { id: 'reference', type: 'circle', source: 'related' },
      ],
    };
    const paths = [root, `${root}/1/1/0`, `${root}/style.json`, ...[
      'markers.png', 'markers.json', 'markers@2x.png', 'markers@2x.json', 'reference.geojson',
      'fonts/Test%20Sans,Test%20Fallback/0-255.pbf',
    ].map((name) => `${root}/resources/${name}`)];
    const styleFile = join(dirname(filename), 'private-style.json');
    const referenceFile = join(dirname(filename), 'reference.geojson');
    await writeFile(styleFile, JSON.stringify(style));
    await writeFile(join(dirname(filename), 'markers.png'), solidPng([220, 31, 71]));
    await writeFile(join(dirname(filename), 'test-glyphs.pbf'), testGlyphs());
    await writeFile(join(dirname(filename), 'markers.json'), JSON.stringify({
      marker: { x: 0, y: 0, width: 18, height: 18, pixelRatio: 1 },
    }));
    await writeFile(join(dirname(filename), 'markers@2x.json'), JSON.stringify({
      marker: { x: 0, y: 0, width: 36, height: 36, pixelRatio: 2 },
    }));
    const reference = { type: 'Feature', geometry: { type: 'Point', coordinates: [1.2, 1.2] },
      properties: { id: 'map-reference' } };
    await writeFile(referenceFile, JSON.stringify(reference));
    const configured = { ...platform, publications: { ...platform.publications,
      [id]: { ...publication, access: 'private', maplibre: {
        style_file: 'private-style.json',
        resources: { 'markers.png': 'markers.png', 'markers.json': 'markers.json',
          'markers@2x.png': 'markers.png', 'markers@2x.json': 'markers@2x.json',
          'reference.geojson': 'reference.geojson', 'fonts/Test Sans,Test Fallback/0-255.pbf': 'test-glyphs.pbf' },
      } },
    } };
    await t.test('Chrome renders the official public web map from file and loads its linked resources',
      mapLibreBrowserOptions, async () => {
        const publicStyle = { ...configured, publications: { ...configured.publications,
          [id]: { ...configured.publications[id], access: 'public' } } };
        await writeFile(filename, stringify(publicStyle));
        cli('config', 'apply', cli('config', 'plan', filename).planId);
        const client = connectModernMcp(gateway, undefined, 30_000);
        const template = await client('tools/call', { name: 'get_web_map_template',
          arguments: { publication_ids: [id], center: [1, 1], zoom: 5 } });
        assert.notEqual(template.isError, true);
        const evidence = await inspectLocalWebMap({ html: template.content[0].text, gateway,
          results: dirname(filename), color: [220, 31, 71] });
        assert.equal(evidence.protocol, 'file:');
        assert.equal(evidence.rendered, true, 'the red sprite appears in the Chrome screenshot');
        const loaded = evidence.responses.filter(({ status }) => status === 200).map(({ path }) => path);
        for (const path of [root, root + '/style.json', root + '/resources/markers.png',
          root + '/resources/markers.json', root + '/resources/reference.geojson',
          root + '/resources/fonts/Test%20Sans,Test%20Fallback/0-255.pbf']) {
          assert.ok(loaded.some((actual) => decodeURIComponent(actual) === decodeURIComponent(path)),
            'Chrome fetched ' + path + ': ' + loaded.join(', '));
        }
        assert.ok(loaded.some((path) => /^\/mvt\/styled-observations\/\d+\/\d+\/\d+$/.test(path)));
        const denied = await request('/mcp/web-map/v1/publications/observations-copy', 404, { headers: { Origin: 'null' } });
        assert.equal(await denied.text(), '');
        const allowed = await request(root, 204, preflight('null'));
        assert.equal(allowed.headers.get('access-control-allow-origin'), 'null');
        assert.equal(allowed.headers.has('access-control-allow-credentials'), false);
        const protectedLayer = await request('/mvt/observations-copy', 204, preflight('null'));
        assert.equal(protectedLayer.headers.get('access-control-allow-origin'), 'null');
        assert.equal(protectedLayer.headers.has('access-control-allow-credentials'), false);
      });
    await writeFile(filename, stringify(configured));
    const styledPlan = cli('config', 'plan', filename);
    cli('config', 'apply', styledPlan.planId);
    const other = createServer();
    const disallowedOrigin = `http://127.0.0.1:${await waitForPort(other)}`;
    await new Promise((resolve) => other.close(resolve));
    for (const path of paths) {
      const response = await request(path, 204, preflight(browserOrigin));
      assert.equal(response.headers.get('access-control-allow-origin'), browserOrigin);
      assert.equal(response.headers.get('access-control-allow-headers'), 'Authorization');
      assert.equal(response.headers.get('access-control-allow-credentials'), null);
      assert.equal(await response.text(), '');
      const denied = await request(path, 404, preflight(disallowedOrigin));
      assert.equal(denied.headers.get('access-control-allow-origin'), null);
      assert.match(denied.headers.get('vary'), /\bOrigin\b/i);
      const anonymous = await request(path, 401, { headers: { Origin: browserOrigin } });
      assert.equal(anonymous.headers.get('access-control-allow-origin'), browserOrigin);
    }
    const account = await fetch(gateway + '/api/auth/sign-in/email', preflight(browserOrigin));
    assert.equal(account.headers.get('access-control-allow-origin'), null);
    const email = 'styled-map-reader@example.test';
    const password = randomBytes(24).toString('hex');
    await register(email, password);
    const cookie = await signIn(email, password);
    const created = await auth('tokens/create', { name: 'Styled map' }, cookie);
    assert.equal(created.status, 201);
    const { secret, id: tokenId } = await created.json();
    const bearer = { Origin: browserOrigin, Authorization: `Bearer ${secret}` };
    async function verifyAccess(status, headers = bearer) {
      for (const path of paths) {
        const response = await request(path, status, { headers });
        await response.body?.cancel();
      }
    }
    await verifyAccess(403);
    cli('access', 'grant', id, '--email', email);
    await verifyAccess(200);
    const oauth = await startMcpAuthorization(gateway + '/mcp', 'http://127.0.0.1:8765/callback');
    const consent = new URL(oauth.authorizationUrl);
    consent.searchParams.set('decision', 'allow');
    const approved = await fetch(new URL(consent.pathname, gateway), {
      method: 'POST', body: consent.searchParams, redirect: 'manual',
      headers: { Cookie: cookie, Origin: gateway, Connection: 'close' },
    });
    assert.equal(approved.status, 303);
    const { access_token: accessToken } = await oauth.exchange(approved.headers.get('location'));
    const credentials = { Authorization: `Bearer ${accessToken}` };
    const clients = [await connectMcp(gateway, credentials), connectModernMcp(gateway, credentials)];
    const calls = clients.map((client) => (name, args = {}) => client('tools/call', { name,
      arguments: { publication_id: id, ...args } }));
    for (const call of calls) {
      const description = (await call('describe_publication')).structuredContent;
      const styleUrl = description.protocol_metadata.style_url;
      assert.equal(styleUrl, gateway + paths[2]);
      const deliveredStyle = await request(new URL(styleUrl).pathname, 200, { headers: bearer });
      assert.equal((await deliveredStyle.json()).sprite, `${gateway}${root}/resources/markers`);
      const tilejson = (await call('get_tilejson')).structuredContent;
      assert.equal(tilejson.url, gateway + root);
      assert.equal(tilejson.tilejson.vector_layers[0].id, id);
      const tile = (await call('get_xyz_tile', { z: 1, x: 1, y: 0 })).structuredContent;
      assert.equal(tile.url, gateway + paths[1]);
      assert.equal(tile.empty, false);
    }
    const canonical = await (await request(paths[2], 200, { headers: bearer })).json();
    assert.equal(canonical.sources.points.url, gateway + root);
    assert.equal(canonical.sources.related.data, `${gateway}${root}/resources/reference.geojson`);
    assert.equal(canonical.sprite, `${gateway}${root}/resources/markers`);
    assert.equal(canonical.glyphs, `${gateway}${root}/resources/fonts/{fontstack}/{range}.pbf`);
    const blocked = await request(paths[2], 200, { headers: { ...bearer, Origin: disallowedOrigin } });
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);
    await request(`${root}/resources/unlisted.png`, 404, { headers: bearer });

    await t.test('Chrome grants two local maps independently and applies the recipient’s current publication rights',
      mapLibreBrowserOptions, async () => {
        cli('access', 'grant', 'observations-hidden', '--email', email);
        const reader = 'received-map-reader@example.test';
        const guest = 'received-map-guest@example.test';
        await register(reader, password);
        await register(guest, password);
        cli('access', 'grant', id, '--email', reader);
        const template = await connectModernMcp(gateway, credentials, 30_000)('tools/call', {
          name: 'get_web_map_template',
          arguments: { publication_ids: ['observations', 'observations-copy', id, 'observations-hidden'],
            center: [1, 1], zoom: 5 },
        });
        assert.notEqual(template.isError, true);
        const html = template.content[0].text;
        assert.doesNotMatch(html, /Title unavailable to this reader|gwm_|gwr_|device_code|bearer/i);
        assert.ok(!html.includes(accessToken));
        const fileOptions = () => Array.from(document.querySelector('#gis-map-publication').options, (option) => option.value);
        const readOptions = (tab) => tab.evaluate(`(${fileOptions})()`);
        const evidence = await inspectLocalWebMap({ html, gateway, results: dirname(filename),
          name: 'protected-local-web-map', color: [220, 31, 71],
          async interact({ tab, findTab, until, openMap, newContext }) {
            const ready = async (tab, stage) => {
              await tab.focus();
              let state;
              return until(async () => {
                state = await tab.evaluate(`(() => {
                  const status = document.querySelector('#gis-map-status');
                  return { ready: status?.hidden, message: status?.textContent };
                })()`);
                return state.ready;
              }, () => `${stage}: the local map did not finish drawing. ${JSON.stringify({ state, responses: tab.responses })}`);
            };
            const click = (tab, selector) => tab.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
            const options = async (tab, expected) => {
              let actual;
              await until(async () => {
                actual = await readOptions(tab);
                return actual?.join(',') === expected.join(',');
              }, () => 'The local map did not update its accessible publications. ' +
                JSON.stringify({ expected, actual, responses: tab.responses.slice(-25) }));
            };
            const begin = async (tab) => {
              await tab.focus();
              await until(() => tab.evaluate('Boolean(document.querySelector("#gis-access-request"))'),
                () => 'The map did not offer to request access.');
              await click(tab, '#gis-access-request');
              const info = await until(async () => {
                const code = await tab.evaluate('document.querySelector("#gis-access-code")?.textContent');
                const url = await tab.evaluate('document.querySelector("#gis-access-link")?.href');
                return code && url && { code, url };
              }, () => 'The map did not publish its confirmation code.');
              return { ...info, site: await findTab(info.url) };
            };
            const signInBrowser = async (site, address) => {
              const login = 'form[action="/api/auth/sign-in/email"]';
              await until(() => site.evaluate(`Boolean(document.querySelector('${login}'))`),
                () => 'The confirmation site did not ask for login.');
              await site.evaluate(`(() => {
                const form = document.querySelector('${login}');
                form.elements.namedItem('email').value = ${JSON.stringify(address)};
                form.elements.namedItem('password').value = ${JSON.stringify(password)};
                form.requestSubmit();
              })()`);
            };
            const sameCode = (request) => until(() => request.site.evaluate(
              `document.querySelector('#gis-approval-code')?.textContent === ${JSON.stringify(request.code)}`),
            () => 'The map and GIS Platform showed different confirmation codes.');
            const choose = async (tab, id) => {
              await tab.focus();
              await tab.evaluate(`(() => {
                const select = document.querySelector('#gis-map-publication');
                select.value = ${JSON.stringify(id)};
                select.dispatchEvent(new Event('change'));
              })()`);
            };
            const select = async (tab, id) => {
              await choose(tab, id);
              await ready(tab, 'Selecting ' + id);
            };

            await ready(tab, 'The first map');
            await options(tab, ['observations']);
            const first = await begin(tab);
            await signInBrowser(first.site, reader);
            await sameCode(first);
            assert.deepEqual(await first.site.evaluate(
              'Array.from(document.querySelectorAll("main li"), (item) => item.textContent)'),
            ['Registered observations', 'Observations']);
            assert.equal(await first.site.evaluate("document.body.innerText.includes('Title unavailable to this reader')"), false);
            const second = await openMap();
            await ready(second, 'The second map');
            const other = await begin(second);
            assert.notEqual(other.code, first.code);
            await sameCode(other);
            assert.equal(await other.site.evaluate('Boolean(document.querySelector("input[type=password]"))'), false);

            await tab.evaluate(`(() => {
              const original = window.setTimeout;
              window.setTimeout = (callback, delay, ...args) => {
                if (delay >= 240_000 && delay <= 300_000) {
                  window.setTimeout = original;
                  return original(callback, 1500, ...args);
                }
                return original(callback, delay, ...args);
              };
              const fetch = window.fetch;
              window.fetch = async (...args) => {
                const response = await fetch.apply(window, args);
                if (args[1]?.body instanceof URLSearchParams &&
                  args[1].body.get('grant_type') === 'refresh_token') {
                  window.fetch = fetch;
                  throw new TypeError('The network dropped the first refresh response.');
                }
                return response;
              };
            })()`);
            await click(first.site, 'button[value="allow"]');
            await options(tab, ['observations', 'observations-copy', id]);
            assert.deepEqual(await tab.evaluate(
              'Array.from(document.querySelectorAll("#gis-access-unavailable li"), (item) => item.textContent)'),
            ['Публикация observations-hidden недоступна.']);
            await first.site.close();
            assert.deepEqual(await readOptions(second), ['observations']);
            await click(other.site, 'button[value="deny"]');
            await until(() => second.evaluate('document.querySelector("#gis-access-status").textContent.includes("не предоставлен")'),
              () => 'The second map did not handle denial.');
            await ready(second, 'The second map after denial');
            assert.deepEqual(await readOptions(second), ['observations']);
            await other.site.close();
            await second.close();
            const tokenResponses = (tab) => tab.responses.filter(({ path, status }) =>
              path === '/mcp/web-map/v1/token' && status === 200).length;
            await until(() => tokenResponses(tab) >= 3, () => 'The open map did not recover a dropped refresh.');
            assert.deepEqual(await readOptions(tab), ['observations', 'observations-copy', id]);
            assert.equal(await tab.evaluate('document.querySelector("#gis-access-request").hidden'), true);
            moveWebMapFixtureDeadlines(`UPDATE web_map_grant SET previous_access_expires_at = now() - interval '1 second'
              WHERE user_id = (SELECT id FROM "user" WHERE email = 'received-map-reader@example.test');`);

            const context = await newContext();
            const forwarded = await openMap(context);
            await ready(forwarded, 'The forwarded map');
            const recipient = await begin(forwarded);
            await signInBrowser(recipient.site, guest);
            await sameCode(recipient);
            assert.deepEqual(await recipient.site.evaluate(
              'Array.from(document.querySelectorAll("main li"), (item) => item.textContent)'), ['Registered observations']);
            await click(recipient.site, 'button[value="allow"]');
            await options(forwarded, ['observations', 'observations-copy']);
            await recipient.site.close();
            await select(forwarded, 'observations-copy');
            assert.ok(forwarded.responses.some(({ path, status }) => path === '/mvt/observations-copy' && status === 200));
            cli('access', 'grant', id, '--email', guest);
            await forwarded.reload();
            await ready(forwarded, 'The reloaded map');
            await options(forwarded, ['observations']);
            const reloaded = await begin(forwarded);
            assert.notEqual(reloaded.code, recipient.code);
            await sameCode(reloaded);
            await click(reloaded.site, 'button[value="allow"]');
            await options(forwarded, ['observations', 'observations-copy', id]);
            await reloaded.site.close();
            await select(forwarded, id);
            await forwarded.evaluate(`(() => {
              const fetch = window.fetch;
              window.fetch = (input, init) => {
                if (new URL(input, location.href).pathname !== '/mvt/observations') return fetch.call(window, input, init);
                window.fetch = fetch;
                return new Promise((resolve) => {
                  window.finishPublicLayer = () => resolve(fetch.call(window, input, init));
                });
              };
            })()`);
            cli('access', 'revoke', id, '--email', guest);
            await forwarded.zoomIn();
            await options(forwarded, ['observations', 'observations-copy']);
            await until(() => forwarded.evaluate('typeof window.finishPublicLayer === "function"'),
              () => 'The fallback public layer did not begin loading.');
            assert.equal(await forwarded.evaluate('Boolean(document.querySelector("canvas"))'), false);
            await forwarded.evaluate('window.finishPublicLayer(); void 0');
            await ready(forwarded, 'The map after a publication right was revoked');
            assert.ok(forwarded.responses.some(({ path, status }) =>
              /^\/mvt\/styled-observations\/\d+\/\d+\/\d+$/.test(path) && status === 403));
            await select(forwarded, 'observations-copy');
            moveWebMapFixtureDeadlines(`UPDATE web_map_grant SET access_expires_at = now() - interval '1 second',
              previous_access_expires_at = now() - interval '1 second'
              WHERE user_id = (SELECT id FROM "user" WHERE email = 'received-map-guest@example.test');`);
            const beforeRecovery = tokenResponses(forwarded);
            await choose(forwarded, 'observations-copy');
            await until(() => tokenResponses(forwarded) > beforeRecovery, () => 'The expired read token was not renewed.');
            await ready(forwarded, 'The map after a successful recovery');
            cli('users', 'block', '--email', guest);
            cli('users', 'unblock', '--email', guest);
            await forwarded.zoomIn();
            await options(forwarded, ['observations']);
            await ready(forwarded, 'The map after its grant was revoked');
            assert.equal(await forwarded.evaluate('document.querySelector("#gis-access-request").hidden'), false);
            await forwarded.close();
            const reopened = await openMap(context);
            await ready(reopened, 'A new tab after closing the map');
            await options(reopened, ['observations']);
            const last = await begin(reopened);
            assert.notEqual(last.code, reloaded.code);
            const session = await until(() => last.site.evaluate(`(() => {
              if (document.querySelector('#gis-approval-code')) return 'signed-in';
              if (document.querySelector('form[action="/api/auth/sign-in/email"]')) return 'sign-in';
            })()`), () => 'The reopened map did not show a login or confirmation.');
            if (session === 'sign-in') await signInBrowser(last.site, guest);
            await sameCode(last);
            await click(last.site, 'button[value="allow"]');
            await options(reopened, ['observations', 'observations-copy']);
            await last.site.close();
            await reopened.focus();
            await reopened.evaluate(`(() => {
              const time = Date.now;
              Date.now = () => time() + 9 * 60 * 60 * 1000;
              document.dispatchEvent(new Event('visibilitychange'));
            })()`);
            await options(reopened, ['observations']);
            assert.equal(await reopened.evaluate('document.querySelector("#gis-access-request").hidden'), false);
            await reopened.close();
            const beforeProtectedRead = tab.responses.length;
            const renewals = tokenResponses(tab);
            await select(tab, id);
            assert.equal(tokenResponses(tab), renewals, 'the scheduled renewal already updated this tab');
            assert.ok(tab.responses.slice(beforeProtectedRead).some(({ path, status }) =>
              path === root + '/style.json' && status === 200));
            assert.equal(tab.responses.slice(beforeProtectedRead).some(({ path, status }) =>
              path.startsWith(root + '/') && status === 401), false);
          } });
        assert.equal(evidence.protocol, 'file:');
        assert.equal(evidence.rendered, true);
        const loaded = evidence.responses.filter(({ status }) => status === 200).map(({ path }) => path);
        for (const resource of paths.filter((path) => path !== root + '/1/1/0' && !path.includes('@2x'))) {
          assert.ok(loaded.some((path) => decodeURIComponent(path) === decodeURIComponent(resource)), resource);
        }
        assert.ok(loaded.some((path) => /^\/mvt\/styled-observations\/\d+\/\d+\/\d+$/.test(path)));
        assert.equal(loaded.some((path) => path.includes('observations-hidden')), false);
        // Chrome reports the page request headers. Check the worker responses above.
        const privateReads = evidence.requests.filter(({ method, path, authorization }) =>
          method === 'GET' && path.startsWith(root) && typeof authorization === 'boolean');
        assert.ok(privateReads.length >= 5);
        assert.ok(privateReads.every(({ authorization, cookie }) => authorization === true && cookie === false));
      });

    await t.test('Chrome loads the linked map and sees grant revocation in the same browser', mapLibreBrowserOptions, async () => {
      const fixture = { paths: paths.map((path) => gateway + path), root: gateway + root, style: gateway + paths[2], secret };
      const script = `
        const fixture = ${JSON.stringify(fixture)};
        const headers = { Authorization: 'Bearer ' + fixture.secret };
        const requested = new Set();
        const map = new Map({
          container: 'map', center: [1, 1], zoom: 5, pixelRatio: 2, attributionControl: false, style: fixture.style,
          transformRequest: (url) => {
            if (url !== fixture.root && !url.startsWith(fixture.root + '/')) return { url };
            requested.add(url);
            return { url, headers };
          },
        });
        await new Promise((resolve, reject) => {
          map.once('error', ({ error }) => reject(error));
          map.once('idle', resolve);
        });
        const images = map.listImages();
        const rendered = map.queryRenderedFeatures({ layers: ['observations', 'reference', 'labels'] })
          .map(({ properties, layer }) => ({ id: properties.id, layer: layer.id }));
        await report({ images, rendered, requested: [...requested] });
        const statuses = await Promise.all(fixture.paths.map(async (url) => (await fetch(url, { headers })).status));
        map.remove();
        await report({ statuses });`;
      const [loaded, revoked] = await renderMapLibre({ origin: browserOrigin, results: dirname(filename),
        name: 'protected-maplibre', script, frameCount: 2,
        afterFirstRender: () => cli('access', 'revoke', id, '--email', email) });
      assert.ok(loaded.images.includes('marker'));
      assert.ok(loaded.rendered.some(({ id, layer }) => id === 'row-1' && layer === 'observations'));
      assert.ok(loaded.rendered.some(({ id, layer }) => id === 'map-reference' && layer === 'reference'));
      assert.ok(loaded.rendered.some(({ id, layer }) => id === 'map-reference' && layer === 'labels'));
      for (const path of [paths[0], ...paths.slice(2)].filter((path) => !/markers\.(png|json)$/.test(path))) {
        assert.ok(loaded.requested.some((url) => decodeURIComponent(url) === decodeURIComponent(gateway + path)), path);
      }
      assert.ok(loaded.requested.some((url) => /^\/mvt\/styled-observations\/\d+\/\d+\/\d+$/.test(new URL(url).pathname)));
      assert.deepEqual(revoked.statuses, paths.map(() => 403));
      cli('access', 'grant', id, '--email', email);
      const deniedScript = `
        const fixture = ${JSON.stringify(fixture)};
        const map = new Map({
          container: 'map', style: fixture.style,
          transformRequest: (url) => url === fixture.style
            ? { url, headers: { Authorization: 'Bearer ' + fixture.secret } } : { url },
        });
        const reason = await new Promise((resolve) => {
          map.once('error', ({ error }) => resolve(error.message));
          map.once('load', () => resolve(null));
        });
        map.remove();
        await report({ reason });`;
      const [denied] = await renderMapLibre({ origin: disallowedOrigin, results: dirname(filename),
        name: 'disallowed-maplibre', script: deniedScript, frameCount: 1 });
      assert.match(denied.reason, /Failed to fetch/);
    });

    cli('access', 'revoke', id, '--email', email);
    await verifyAccess(403);
    for (const call of calls) {
      for (const [name, args] of [['describe_publication', {}], ['get_tilejson', {}], ['get_xyz_tile', { z: 1, x: 1, y: 0 }]]) {
        const hidden = await call(name, args);
        const unknown = await call(name, { ...args, publication_id: 'unknown-martin' });
        assert.equal(hidden.isError, true);
        assert.deepEqual(hidden.content, unknown.content);
        assert.match(hidden.content[0].text, /Публикация не найдена/);
      }
    }
    cli('access', 'grant', id, '--email', email);
    assert.equal((await auth('tokens/revoke', { id: tokenId }, cookie)).status, 204);
    await verifyAccess(401);
    cli('config', 'apply', cli('config', 'plan', '--rollback-to', plan.planId).planId);
    await request(`${root}/style.json`, 404);
  });

  await t.test('the same XYZ URL reflects committed inserts, updates and deletes', async () => {
    const path = '/mvt/observations/2/0/1';
    assert.equal((await request(path, 204)).body, null);
    sql(`BEGIN;
      INSERT INTO gis.observations VALUES ('row-fresh', 'New point', ST_SetSRID(ST_MakePoint(-135, 45), 4326));
      COMMIT;`);
    assert.equal((await features(path, 'observations'))[0].properties.label, 'New point');
    sql("UPDATE gis.observations SET label = 'Updated point' WHERE id = 'row-fresh';");
    assert.equal((await features(path, 'observations'))[0].properties.label, 'Updated point');
    sql("DELETE FROM gis.observations WHERE id = 'row-fresh';");
    assert.equal((await request(path, 204)).body, null);
  });

  await t.test('validation rejects a freshness budget below the source lag', async () => {
    await writeFile(filename, stringify({
      ...platform, sources: { ...platform.sources, observations: { ...platform.sources.observations, max_lag_seconds: 1 } },
    }));
    invalidConfig(/max_lag_seconds exceeds freshness\.max_delay_seconds/);
  });

  await t.test('a failed PostGIS preflight keeps the active gateway open', async () => {
    const invalidFile = join(dirname(filename), 'incorrect-reader-password');
    await writeFile(invalidFile, randomBytes(24).toString('hex'), { mode: 0o600 });
    await writeFile(filename, stringify({
      ...platform, postgis_connections: { live: { ...platform.postgis_connections.live, password_file: invalidFile } },
    }));
    const invalid = cli('config', 'plan', filename);
    const child = spawn(process.execPath, ['dist/cli.js', 'config', 'apply', invalid.planId, '--json'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (part) => { stdout += part; });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    const statuses = [];
    while (child.exitCode === null && child.signalCode === null) {
      const result = await fetch(gateway + '/mvt/observations', { headers: { Connection: 'close' },
        signal: AbortSignal.timeout(5_000) }).catch(() => null);
      statuses.push(result?.status);
      await result?.body?.cancel();
      await setTimeout(100);
    }
    assert.equal(await exited, 6, stdout);
    assert.match(JSON.parse(stdout).data.message, /Martin provider .* failed to open its PostGIS sources/);
    assert.ok(statuses.length && statuses.every((status) => status === 200), JSON.stringify(statuses));
    assert.equal((await features('/mvt/observations/1/1/0', 'observations'))[0].properties.id, 'row-1');
  });

  await t.test('TileJSON preflight rejects external resource extensions from source comments', async () => {
    sql(`CREATE VIEW gis.unsupported_metadata AS SELECT * FROM gis.observations;
      GRANT SELECT ON gis.unsupported_metadata TO gis_reader;
      COMMENT ON VIEW gis.unsupported_metadata IS '{"data":["http://example.invalid/internal.geojson"]}';`);
    await writeFile(filename, stringify({
      ...platform,
      sources: { ...platform.sources, extra: { ...platform.sources.observations, relation: 'unsupported_metadata' } },
      publications: { ...platform.publications,
        extra: { ...publication, source: 'extra', mvt_properties: ['label'] } },
    }));
    const invalid = cli('config', 'plan', filename);
    const result = spawnSync(process.execPath, ['dist/cli.js', 'config', 'apply', invalid.planId, '--json'], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 6, result.stdout);
    assert.match(JSON.parse(result.stdout).data.message, /Martin provider .* failed to open its PostGIS sources/);
    await request('/mvt/extra', 404);
  });

  await t.test('moving to another Martin instance preserves publication URLs and access', async () => {
    const provider = platform.providers['martin-east'];
    const moved = {
      ...platform,
      providers: { 'control-features': platform.providers['control-features'],
        'martin-west': { ...provider, api: { ...provider.api, base_path: '/native', port: 3005 } } },
      publications: Object.fromEntries(Object.entries(platform.publications).map(([id, entry]) =>
        [id, entry.protocol === 'mvt' ? { ...entry, provider: 'martin-west' } : entry])),
    };
    await writeFile(filename, stringify(moved));
    const candidate = cli('config', 'plan', filename);
    assert.equal(candidate.newUrl, plan.newUrl);
    cli('config', 'apply', candidate.planId);
    assert.deepEqual((await (await request('/mvt/observations')).json()).tiles,
      [gateway + '/mvt/observations/{z}/{x}/{y}']);
    await request('/mvt/observations-copy', 401);
    const rollback = cli('config', 'plan', '--rollback-to', plan.planId);
    cli('config', 'apply', rollback.planId);
    assert.equal((await features('/mvt/observations/1/1/0', 'observations'))[0].properties.id, 'row-1');
  });

  await t.test('removing the last MVT publication leaves the configured instance dormant until rollback', async () => {
    await writeFile(filename, stringify({ ...platform, publications: { control: platform.publications.control } }));
    const remove = cli('config', 'plan', filename);
    cli('config', 'apply', remove.planId);
    assert.equal(martinContainer(), '');
    await request('/mvt/observations', 404);
    await request('/pygeoapi/features/collections/control?f=json');
    const rollback = cli('config', 'plan', '--rollback-to', plan.planId);
    cli('config', 'apply', rollback.planId);
    assert.equal((await features('/mvt/observations/1/1/0', 'observations'))[0].properties.id, 'row-1');
  });

  const archiveTile = solidPng([214, 57, 49]);
  const withArchive = { ...platform,
    postgis_connections: { ...platform.postgis_connections,
      other: { ...platform.postgis_connections.live, host: 'other-postgis' } },
    sources: { ...platform.sources, alternate: { ...platform.sources.observations, connection: 'other' },
      'file-tile': { type: 'mbtiles', path: './isolated.mbtiles' } },
    providers: { ...platform.providers, archives: { type: 'martin', image: martin, api: platform.providers['martin-east'].api },
      'martin-other': { ...platform.providers['martin-east'] } },
    publications: { ...platform.publications,
      'other-observations': { ...publication, source: 'alternate', provider: 'martin-other' },
      'file-tile': { source: 'file-tile', provider: 'archives', protocol: 'mvt',
      access: 'public', title: 'Archive tile', description: 'Independent archive source', extent: [-180, -85, 180, 85] } },
  };
  await t.test('the archive and two external databases use independent Martin instances at /mvt', async () => {
    const existing = martinContainer();
    const archiveFile = join(dirname(filename), 'isolated.mbtiles');
    writeMbtiles(archiveFile, archiveTile);
    {
      using archive = new DatabaseSync(archiveFile);
      archive.exec(`UPDATE metadata SET value = '1' WHERE name = 'maxzoom';
        INSERT INTO tiles SELECT 1, 1, 0, tile_data FROM tiles WHERE zoom_level = 0;`);
    }
    await writeFile(filename, stringify(withArchive));
    const archive = cli('config', 'plan', filename);
    assert.ok(archive.services.includes('provider-archives'));
    assert.ok(!archive.services.includes('provider-martin-east'));
    cli('config', 'apply', archive.planId);
    assert.equal(martinContainer(), existing);
    assert.equal((await features('/mvt/observations/1/1/0', 'observations'))[0].properties.id, 'row-1');
    assert.equal((await features('/mvt/other-observations/1/1/0', 'other-observations'))[0].properties.label,
      'Independent PostGIS');
    assert.deepEqual(Buffer.from(await (await request('/mvt/file-tile/0/0/0')).arrayBuffer()), archiveTile);
    assert.equal((await request('/mvt/file-tile/1/0/0', 204)).body, null);
    for (const client of [await connectMcp(gateway), connectModernMcp(gateway)]) {
      const tile = (z) => client('tools/call', { name: 'get_xyz_tile', arguments: { publication_id: 'file-tile', z, x: 0, y: 0 } });
      const found = await tile(0);
      assert.equal(found.structuredContent.media_type, 'image/png');
      assert.equal(found.structuredContent.empty, false);
      const empty = await tile(1);
      assert.equal(empty.structuredContent.media_type, 'image/png');
      assert.equal(empty.structuredContent.empty, true);
    }
  });

  await t.test('one Martin reads both databases for MVT and Tiles alongside its MBTiles archive', async () => {
    const { archives, 'martin-other': other, ...providers } = withArchive.providers;
    const { control, ...otherPublications } = withArchive.publications;
    const combined = {
      ...withArchive,
      providers: { ...providers, 'combined-ogc': {
        type: 'pygeoapi',
        image: 'geopython/pygeoapi:0.24.0@sha256:a62895f2585ef1fcd1fc97ec35bf13177becc1334a622172a2c5c4d2145b8f0a',
        api: { protocols: ['features', 'tiles'], scheme: 'http', port: 80, base_path: '/',
          links: 'canonical', readiness: '/openapi' },
      } },
      publications: { ...otherPublications,
        control: { ...control, provider: 'combined-ogc' },
        'features-other': { ...control, source: 'alternate', provider: 'combined-ogc' },
        'other-observations': { ...otherPublications['other-observations'], provider: 'martin-east' },
        'file-tile': { ...otherPublications['file-tile'], provider: 'martin-east' },
        'tiles-live': { ...publication, provider: 'combined-ogc', tile_provider: 'martin-east', protocol: 'tiles' },
        'tiles-other': { ...publication, source: 'alternate', provider: 'combined-ogc', tile_provider: 'martin-east', protocol: 'tiles' },
      },
    };
    const ogc = '/combined-ogc/features/collections';
    const tiles = '/combined-ogc/tiles/collections';
    const tilePath = (id) => `${tiles}/${id}/tiles/WebMercatorQuad/1/0/1`;
    const archiveUrl = '/mvt/file-tile/0/0/0';
    await writeFile(filename, stringify(combined));
    cli('config', 'apply', cli('config', 'plan', filename).planId);
    try {
      assert.equal((await (await request(ogc + '/control/items?f=json')).json()).features.length, 3);
      assert.equal((await (await request(ogc + '/features-other/items?f=json')).json()).features[0].properties.label,
        'Independent PostGIS');
      const live = (await features('/mvt/observations/1/1/0', 'observations'))[0].properties.label;
      assert.notEqual(live, 'Independent PostGIS');
      assert.equal((await features('/mvt/other-observations/1/1/0', 'other-observations'))[0].properties.label,
        'Independent PostGIS');
      assert.equal((await features(tilePath('tiles-live'), 'tiles-live'))[0].properties.label, live);
      assert.equal((await features(tilePath('tiles-other'), 'tiles-other'))[0].properties.label, 'Independent PostGIS');
      assert.deepEqual(Buffer.from(await (await request(archiveUrl)).arrayBuffer()), archiveTile);
      docker('stop', database);
      try {
        await request('/mvt/observations/1/1/0', 503);
        await request(tilePath('tiles-live'), 503);
        assert.equal((await features(tilePath('tiles-other'), 'tiles-other'))[0].properties.label, 'Independent PostGIS');
        assert.deepEqual(Buffer.from(await (await request(archiveUrl)).arrayBuffer()), archiveTile);
      } finally {
        docker('start', database);
        await waitForDatabase();
      }
      assert.equal((await features(tilePath('tiles-live'), 'tiles-live'))[0].properties.label, live);

      await writeFile(join(dirname(filename), 'broken.mbtiles'), 'invalid tile archive');
      await writeFile(filename, stringify({ ...combined, sources: { ...combined.sources,
        'file-tile': { type: 'mbtiles', path: './broken.mbtiles' },
      } }));
      const invalid = cli('config', 'plan', filename);
      const result = spawnSync(process.execPath, ['dist/cli.js', 'config', 'apply', invalid.planId, '--json'],
        { encoding: 'utf8', windowsHide: true });
      assert.ifError(result.error);
      assert.equal(result.status, 6, result.stdout);
      assert.match(JSON.parse(result.stdout).data.message, /PostGIS sources and tile archives/);
      assert.deepEqual(Buffer.from(await (await request(archiveUrl)).arrayBuffer()), archiveTile);
    } finally {
      await writeFile(filename, stringify(withArchive));
      cli('config', 'apply', cli('config', 'plan', filename).planId);
    }
  });

  await t.test('confirmed Martin routes recover after a cold start with PostGIS offline', async () => {
    const tile = '/mvt/observations/1/1/0';
    const file = '/mvt/file-tile/0/0/0';
    const openapi = '/pygeoapi/features/openapi?f=json';
    const before = await (await request(openapi)).json();
    const containers = docker('ps', '-q', '--filter', `label=com.docker.compose.project=${project}`).split(/\s+/);
    assert.ok(containers.length > 1);
    docker('stop', database);
    try {
      assert.equal((await (await request(tile, 503)).json()).code, 'ServiceUnavailable');
      assert.equal((await (await request('/mvt/observations', 503)).json()).code, 'ServiceUnavailable');
      docker('stop', ...containers);
      const { planId } = cli('config', 'plan', filename);
      cli('config', 'apply', planId);
      assert.equal(cli('status').currentVersion, planId);
      assert.deepEqual(await (await request(openapi)).json(), before);
      assert.deepEqual(Buffer.from(await (await request(file)).arrayBuffer()), archiveTile);
      assert.equal((await features('/mvt/other-observations/1/1/0', 'other-observations'))[0].properties.label,
        'Independent PostGIS');
      assert.equal((await (await request(tile, 503)).json()).code, 'ServiceUnavailable');
    } finally {
      docker('start', database);
      await waitForDatabase();
    }
    let status;
    for (let attempt = 0; attempt < 45; attempt++) {
      const response = await fetch(gateway + tile, {
        headers: { Connection: 'close' }, signal: AbortSignal.timeout(5000),
      });
      status = response.status;
      await response.body?.cancel();
      if (status === 200) break;
      await setTimeout(1000);
    }
    assert.equal(status, 200);
    assert.equal((await features(tile, 'observations'))[0].properties.id, 'row-1');
  });

  await t.test('a down Martin instance does not block an update to an independent provider', async () => {
    const container = martinContainer();
    assert.ok(container);
    docker('stop', database);
    docker('stop', container);
    await writeFile(filename, stringify({
      ...withArchive,
      publications: { ...withArchive.publications, control: { ...platform.publications.control, title: 'Updated control' } },
    }));
    const update = cli('config', 'plan', filename);
    cli('config', 'apply', update.planId);
    const control = '/pygeoapi/features/collections/control?f=json';
    const response = await request(control).catch(async (error) => {
      // Docker Desktop can reset the first connection after replacing Caddy.
      if (!['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code)) throw error;
      await setTimeout(100);
      return request(control);
    });
    const collection = await response.json();
    assert.equal(collection.title, 'Updated control');
    await request('/mvt/observations/1/1/0', 503);
    assert.deepEqual(Buffer.from(await (await request('/mvt/file-tile/0/0/0')).arrayBuffer()), archiveTile);
  });
});
