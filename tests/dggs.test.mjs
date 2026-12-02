import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { cellToLatLng, cellToParent } from 'h3-js';
import { stringify } from 'yaml';
import { auth, register, request, signIn } from './access-client.mjs';
import { measureGateway } from './acceptance-probe.mjs';
import { inspectLocalWebMap, localMapActions } from './local-web-map-browser.mjs';
import { mapLibreBrowserOptions } from './maplibre-browser.mjs';
import { connectMcp, connectModernMcp } from './mcp-client.mjs';
import { startMcpAuthorization } from '../dist/mcp-oauth-client.js';

const gateway = process.env.GIS_TEST_PUBLIC_URL;
const tls = new URL(gateway).protocol === 'https:';
const filename = process.env.GIS_TEST_CONFIG;
const project = process.env.COMPOSE_PROJECT_NAME;
const image = 'ghcr.io/landscapegeoinformatics/pydggsapi@sha256:2c2b1683a474243639d59849679e32a434ab5581a7e54ce02879213bf509ea63';

function command(binary, args) {
  const { error, stdout, stderr, status } = spawnSync(binary, args, { encoding: 'utf8', windowsHide: true });
  assert.ifError(error);
  assert.equal(status, 0, stdout + stderr);
  return stdout;
}

function docker(...args) {
  return command('docker', args);
}

function cli(...args) {
  const result = JSON.parse(command(process.execPath, ['dist/cli.js', ...args, '--json']));
  assert.equal(result.status, 'ok', JSON.stringify(result));
  return result;
}

function rejectCli(status, reason, ...args) {
  const result = spawnSync(process.execPath, ['dist/cli.js', ...args, '--json'],
    { encoding: 'utf8', windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout);
  assert.match(JSON.parse(result.stdout).data.message, reason);
}

async function get(path, status = 200, headers) {
  const url = new URL(path, gateway);
  assert.equal(url.origin, gateway, url.href);
  const response = await request(url, { headers: { Connection: 'close', ...headers }, redirect: 'manual' });
  assert.equal(response.status, status, url.href);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response;
}

function polygon(wkb) {
  const bytes = Buffer.from(wkb, 'hex');
  assert.equal(bytes.readUInt8(0), 1);
  assert.equal(bytes.readUInt32LE(1), 3);
  assert.equal(bytes.readUInt32LE(5), 1);
  return { type: 'Polygon', coordinates: [Array.from({ length: bytes.readUInt32LE(9) }, (_, index) =>
    [bytes.readDoubleLE(13 + index * 16), bytes.readDoubleLE(21 + index * 16)])] };
}

const collectionPath = (id) => `/dggs/collections/${id}`;
const zonesPath = (id) => `${collectionPath(id)}/dggs/h3/zones`;
const bboxQuery = (bbox, limit) => new URLSearchParams({
  bbox, 'zone-level': '7', 'compact-zones': 'false', f: 'geojson', geometry: 'zone-region',
  ...(limit && { limit }),
});

test('pydggsapi serves H3 snapshots through the configured gateway', async (t) => {
  const directory = dirname(filename);
  t.after(() => docker('compose', '-p', project, '-f', 'compose.yaml', '-f', 'compose.auth.yaml',
    '-f', 'compose.mailpit.yaml', 'down', '--remove-orphans', '--volumes'));
  const platform = {
    schema_version: 1,
    server: { host: 'localhost', port: Number(new URL(gateway).port),
      ...(tls && { tls: { cert_file: 'https-cert.pem', key_file: 'https-key.pem', ca_file: 'https-cert.pem' } }) },
    sources: Object.fromEntries(['dense', 'sparse'].map((name) => [name, {
      type: 'parquet', path: `${name}-v1.parquet`, id_field: 'h3_id', resolution: 7, properties: ['tally', 'metric'],
    }])),
    providers: { grids: {
      type: 'pydggsapi', image,
      api: { protocol: 'dggs', scheme: 'http', port: 8000, base_path: '/dggs', public_root: '/dggs',
        links: 'canonical', readiness: '/conformance' },
    } },
    cors: { allowed_origins: ['https://client.example.test'] },
    publications: Object.fromEntries([
      ['dense', 'dense', 'public'],
      ['sparse', 'sparse', 'public'],
      ['registered-grid', 'sparse', 'registered'],
      ['private-grid', 'sparse', 'private'],
    ].map(([id, source, access]) => [id, {
      source, access, provider: 'grids', protocol: 'dggs', title: `Grid ${id}`,
      description: `H3 resolution 7 for ${id}`, extent: [11.8, 45, 12.9, 45.9],
    }])),
    auth: {
      mode: 'development', secret_file: 'dggs-secret', postgres_password_file: 'dggs-postgres',
      administrator_emails: ['grids-admin@example.test'], mailpit_port: Number(new URL(process.env.GIS_TEST_MAILPIT).port),
      cli: { port: Number(process.env.GIS_ADMIN_PORT), ca_file: 'ca.pem', cert_file: 'server.pem',
        key_file: 'server-key.pem', operators: { operator: ['access-write', 'diagnostics'] } },
    },
  };
  for (const field of ['secret_file', 'postgres_password_file']) {
    await writeFile(join(directory, platform.auth[field]), randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  docker('run', '--rm', '--platform', 'linux/amd64', '--mount', `type=bind,src=${directory},dst=/fixture`,
    '--mount', `type=bind,src=${resolve('tests/pydggsapi-acceptance.py')},dst=/probe.py,readonly`,
    image, 'python', '/probe.py', 'fixtures', '--safe-integers');
  const plan = async () => {
    await writeFile(filename, stringify(platform));
    cli('config', 'validate', filename);
    return cli('config', 'plan', filename).data;
  };
  const fixture = JSON.parse(await readFile(join(directory, 'oracle.json'), 'utf8'));
  const [lat, lon] = cellToLatLng(fixture.zero);
  const featureId = 'grid/reference';
  const featureRoot = (id) => `/pygeoapi/features/collections/${id}`;
  const denseMapOnly = process.env.GIS_TEST_DGGS_MAP_ONLY === '1';
  platform.sources.reference = { type: 'geojson', path: 'reference.geojson' };
  platform.features_limits = denseMapOnly ? { default_items: 100, max_items: 100 } : { default_items: 1, max_items: 2 };
  await writeFile(join(directory, 'reference.geojson'), JSON.stringify({ type: 'FeatureCollection', features: [{
    type: 'Feature', id: 'grid/nearby', geometry: { type: 'Point', coordinates: [lon - 0.02, lat] },
    properties: { name: 'Nearby point' },
  }, {
    type: 'Feature', id: featureId, geometry: { type: 'Point', coordinates: [lon, lat] },
    properties: { name: 'Reference point' },
  }, ...Array.from({ length: denseMapOnly ? 999 : 0 }, (_, index) => ({
    type: 'Feature', id: 'grid/dense/' + index, geometry: { type: 'Point', coordinates: [12.85, 45.85] },
    properties: { label: 'Point ' + (index + 1) },
  }))] }));
  platform.providers.features = { type: 'pygeoapi' };
  for (const access of ['public', 'registered', 'private']) {
    platform.publications[access + '-point'] = {
      source: 'reference', provider: 'features', protocol: 'features', access, title: `Point ${access}`,
      description: 'Reference point', extent: [11.8, 45, 12.9, 45.9],
    };
  }
  const original = await plan();
  cli('config', 'apply', original.planId);
  if (denseMapOnly) return t.test('Chrome draws Features and DGGS past the previous map limits',
    tls ? { skip: 'Set GIS_TEST_DGGS_LOOPBACK_HTTP=1 for the local HTML in Chrome.' } : mapLibreBrowserOptions, async () => {
      const template = await connectModernMcp(gateway)('tools/call', {
        name: 'get_web_map_template', arguments: {
          publication_ids: ['public-point', 'dense'], center: [12.35, 45.45], zoom: 7,
        },
      });
      assert.notEqual(template.isError, true);
      await inspectLocalWebMap({ html: template.content[0].text, gateway, results: directory,
        name: 'local-map-with-dense-layers', color: [24, 122, 128],
        async interact({ tab, findTab, until }) {
          const { choose } = localMapActions(findTab);
          await until(() => tab.evaluate("Boolean(document.querySelector('canvas'))"),
            () => 'The local map did not create its canvas.');
          await until(() => tab.evaluate(`import(${JSON.stringify(gateway + '/mcp/web-map/v1/maplibre-gl.mjs')}).then(({ Map }) => {
            const getSource = Map.prototype.getSource;
            Map.prototype.getSource = function (id) {
              const source = getSource.call(this, id);
              if (id === 'publication' && source) window.testMapSource = source;
              return source;
            };
            return true;
          })`, true), () => 'Could not observe the MapLibre source.');
          const draw = async (id) => {
            await tab.evaluate('window.testMapSource = undefined');
            await choose(tab, id);
            return until(() => tab.evaluate(`document.querySelector('#gis-map-status').hidden && window.testMapSource
              ? window.testMapSource.getData().then(data => data.features.length) : false`, true),
            () => 'The map did not finish drawing ' + id + ': ' + JSON.stringify(tab.responses));
          };
          const points = await draw('public-point');
          const zones = await draw('dense');
          assert.deepEqual({ points, zones }, { points: 1_001, zones: Object.keys(fixture.cells.dense).length });
        },
      });
    });
  await t.test('Chrome reads public, registered and private Features and H3 publications from the same local map',
    tls ? { skip: 'Set GIS_TEST_DGGS_LOOPBACK_HTTP=1 for the local HTML in Chrome.' } : mapLibreBrowserOptions, async () => {
      const author = 'grids-admin@example.test';
      const reader = 'local-map-grid-reader@example.test';
      const password = randomBytes(24).toString('hex');
      await register(author, password);
      await register(reader, password);
      const cookie = await signIn(author, password);
      const authorization = await startMcpAuthorization(`${gateway}/mcp`, 'http://127.0.0.1:8765/callback');
      const authorizationUrl = new URL(authorization.authorizationUrl);
      const consent = new URLSearchParams(authorizationUrl.search);
      consent.set('decision', 'allow');
      const accepted = await request(authorizationUrl.pathname, {
        method: 'POST', redirect: 'manual', headers: { Origin: gateway, Cookie: cookie }, body: consent,
      });
      assert.equal(accepted.status, 303);
      const token = (await authorization.exchange(accepted.headers.get('Location'))).access_token;
      const publicIds = ['sparse', 'public-point'];
      const registeredIds = ['registered-grid', 'registered-point'];
      const privateIds = ['private-grid', 'private-point'];
      const template = await connectModernMcp(gateway, { Authorization: `Bearer ${token}` })('tools/call', {
        name: 'get_web_map_template', arguments: {
          publication_ids: [...publicIds, ...registeredIds, ...privateIds], center: [lon, lat], zoom: 11,
        },
      });
      assert.notEqual(template.isError, true, 'MCP must offer the same official HTML for H3 and Features publications');
      const html = template.content[0].text;
      assert.doesNotMatch(html, /Grid private-grid|Point private|device_code|gwm_|gwr_/);
      assert.ok(!html.includes(token));
      const evidence = await inspectLocalWebMap({ html, gateway, results: directory,
        name: 'local-vector-map', color: [24, 122, 128],
        async interact({ tab, findTab, until, openMap, newContext }) {
          const { begin, choose, click, sameCode, signInBrowser } = localMapActions(findTab);
          const options = async (target, expected) => {
            let actual;
            await until(async () => {
              actual = await target.evaluate(`Array.from(document.querySelector('#gis-map-publication').options, option => option.value)`);
              return actual.join(',') === expected.join(',');
            }, () => 'The local map did not show the expected publication IDs: ' + JSON.stringify({
              expected, actual, responses: target.responses, errors: target.errors,
            }));
          };
          const draw = async (target, id) => {
            await choose(target, id);
            await until(() => target.evaluate(`Boolean(document.querySelector('canvas')) &&
              document.querySelector('#gis-map-status').hidden`),
            () => 'The local map did not draw ' + id + ': ' + JSON.stringify(target.responses));
            await target.clickMapCenter();
            const detail = await until(() => target.evaluate("document.querySelector('#gis-map-detail pre')?.textContent"),
              () => 'The map did not display data for ' + id + ': ' + JSON.stringify(target.responses));
            const data = JSON.parse(detail);
            const isFeature = id.endsWith('-point');
            const root = isFeature ? featureRoot(id) : collectionPath(id);
            if (isFeature) {
              assert.equal(data.name, 'Reference point');
              assert.ok(target.responses.filter(({ path, status }) => path === root + '/items' && status === 200).length >= 2,
                'The map should follow the collection’s next page.');
            }
            else {
              assert.equal(data.zoneId, fixture.zero);
              assert.deepEqual(data.values[id + '.tally'][0].data, [0]);
            }
            const paths = isFeature ? ['', '/items', '/items/' + encodeURIComponent(featureId)] :
              ['', '/dggs', '/dggs/h3', '/dggs/h3/zones',
                `/dggs/h3/zones/${fixture.zero}`, `/dggs/h3/zones/${fixture.zero}/data`];
            for (const suffix of paths) {
              assert.ok(target.responses.some(({ path, status }) => path === root + suffix && status === 200), root + suffix);
            }
          };
          const confirm = async (target, titles) => {
            const confirmation = await begin(target);
            const { site } = confirmation;
            await signInBrowser(site, reader, password);
            await sameCode(confirmation);
            assert.deepEqual(await site.evaluate("Array.from(document.querySelectorAll('main li'), item => item.textContent)"), titles);
            await click(site, 'button[value="allow"]');
            await until(() => site.evaluate("!document.querySelector('button[value=allow]')"),
              () => 'The site did not record the reader’s decision.');
            await site.close();
          };
          await options(tab, publicIds);
          for (const id of publicIds) await draw(tab, id);
          const deniedMap = await openMap(await newContext());
          await confirm(deniedMap, ['Grid registered-grid', 'Point registered']);
          await options(deniedMap, [...publicIds, ...registeredIds]);
          for (const id of registeredIds) await draw(deniedMap, id);
          for (const id of privateIds) {
            assert.ok(await deniedMap.evaluate(`document.querySelector('#gis-access-unavailable').textContent.includes(${JSON.stringify(id)})`));
            const root = id.endsWith('-point') ? featureRoot(id) : collectionPath(id);
            assert.ok(!deniedMap.responses.some(({ path }) => path.startsWith(root)));
          }
          await deniedMap.close();
          for (const id of privateIds) cli('access', 'grant', id, '--email', reader);
          await confirm(tab, ['Grid registered-grid', 'Point registered', 'Grid private-grid', 'Point private']);
          await options(tab, [...publicIds, ...registeredIds, ...privateIds]);
          for (const id of privateIds) await draw(tab, id);
        },
      });
      assert.equal(evidence.protocol, 'file:');
      assert.equal(evidence.rendered, true);
      for (const [root, count] of [[collectionPath('private-grid'), 6], [featureRoot('private-point'), 3]]) {
        const protectedReads = evidence.requests.filter(({ method, path, authorization }) =>
          method === 'GET' && path.startsWith(root) && authorization !== undefined);
        assert.ok(protectedReads.length >= count, root);
        assert.ok(protectedReads.every(({ authorization, cookie }) => authorization && !cookie), root);
      }
    });
  const base = zonesPath('sparse');
  const dataUrl = new URL(`${base}/${fixture.zero}/data?zone-depth=0`, gateway);
  // Compose may recreate Caddy. Use an independent connection for the first read after apply.
  const readSnapshot = () => new Promise((done, fail) => {
    const getSnapshot = tls ? httpsGet : httpGet;
    const outgoing = getSnapshot(dataUrl, { agent: false, signal: AbortSignal.timeout(10_000) }, async (response) => {
      try {
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers['cache-control'], 'no-store');
        done(JSON.parse(await text(response)));
      } catch (error) {
        fail(error);
      }
    });
    outgoing.on('error', fail);
  });

  await t.test('MCP describes the H3 system and reads zone geometry through both protocol versions', async () => {
    for (const client of [await connectMcp(gateway), connectModernMcp(gateway)]) {
      const call = (name, args = {}) => client('tools/call', { name, arguments: { publication_id: 'sparse', ...args } });
      const { structuredContent: description } = await call('describe_publication');
      assert.deepEqual(description.tools, ['get_zone_info', 'query_zones', 'get_zone_data']);
      const systems = description.protocol_metadata;
      assert.equal(systems.systems_url, gateway + collectionPath('sparse') + '/dggs');
      assert.equal(systems.systems[0].id, 'h3');
      assert.equal(systems.systems[0].description, 'H3 discrete global grid');
      assert.equal(systems.systems[0].resolution, 7);
      assert.equal(systems.systems[0].uri, 'https://h3geo.org/');
      assert.ok(systems.systems[0].linkTemplates.some(({ uriTemplate }) =>
        uriTemplate === `${gateway}${base}/{zoneId}/data`));
      const { structuredContent: zone } = await call('get_zone_info', { zone_id: fixture.zero });
      assert.equal(zone.id, fixture.zero);
      assert.equal(zone.level, 7);
      assert.deepEqual(zone.geometry, polygon(fixture.cells.sparse[fixture.zero]));
      assert.ok(zone.links.some(({ href }) => href === `${gateway}${base}/${fixture.zero}/data`));
    }
  });

  await t.test('MCP reads H3 windows and relative depths without losing zeros or nulls', async () => {
    const bbox = [12.28, 45.41, 12.36, 45.47];
    const broad = [11.8, 45, 12.9, 45.9];
    const parent = cellToParent(fixture.zero, 6);
    const nativeParent = await (await get(`${base}/${parent}/data?zone-depth=0-1`)).json();
    assert.deepEqual(nativeParent.depths, [0, 1]);
    for (const client of [await connectMcp(gateway), connectModernMcp(gateway)]) {
      const call = (name, args, id = 'sparse') => client('tools/call', { name, arguments: { publication_id: id, ...args } });
      const query = (bounds, limit, id) => call('query_zones', { bbox: bounds, zone_level: 7, ...(limit && { limit }) }, id);
      const { structuredContent: result } = await query(bbox, 10_000);
      assert.equal(result.type, 'FeatureCollection');
      assert.deepEqual(result.features.map(({ properties }) => properties.zoneId).sort(), fixture.small.sparse);
      for (const { geometry, properties: { zoneId } } of result.features) {
        assert.deepEqual(geometry, polygon(fixture.cells.sparse[zoneId]));
      }
      assert.equal((await query(broad, undefined, 'dense')).structuredContent.features.length, 1000);
      assert.ok((await query(broad, 1, 'dense')).structuredContent.features.length <= 1);
      assert.deepEqual((await query([-1, 0, 1, 1], 10)).structuredContent.features, []);
      for (const [kind, value] of [['zero', 0], ['null', null], ['positive', Number.MAX_SAFE_INTEGER]]) {
        const { structuredContent: data } = await call('get_zone_data', { zone_id: fixture[kind] });
        assert.equal(data.zoneId, fixture[kind]);
        assert.deepEqual(data.depths, [0]);
        assert.deepEqual(data.values['sparse.tally'][0].data, [value]);
      }
      for (const depth of ['0-1', [0, 1], '0,1']) {
        const { structuredContent } = await call('get_zone_data', { zone_id: parent, zone_depth: depth });
        assert.deepEqual(structuredContent, nativeParent);
      }
      assert.deepEqual((await call('get_zone_data', { zone_id: fixture.missing, zone_depth: 0 })).structuredContent,
        { zoneId: fixture.missing, empty: true, message: 'Нет данных' });
      assert.equal((await call('get_zone_info', { zone_id: fixture.missing })).structuredContent.empty, true);
      for (const [tool, args, field] of [
        ['get_zone_info', { zone_id: 'fffffffffffffff' }, 'zone_id'],
        ['get_zone_data', { zone_id: fixture.zero, zone_depth: 1 }, 'zone_depth'],
        ['get_zone_data', { zone_id: parent, zone_depth: '1-0' }, 'zone_depth'],
        ['query_zones', { bbox, zone_level: 6 }, 'zone_level'],
        ['query_zones', { bbox: [12, 45, 11, 46], zone_level: 7 }, 'bbox'],
        ['query_zones', { bbox, zone_level: 7, limit: 100_000 }, 'limit'],
      ]) {
        const failure = await call(tool, args);
        assert.equal(failure.isError, true);
        assert.match(failure.content[0].text, new RegExp(field));
      }
    }
  });

  await t.test('MCP returns an explicit incomplete DGGS page over the UTF-8 limit', async (boundary) => {
    const sample = await (await get(`${base}?${bboxQuery('12.28,45.41,12.36,45.47', 1000)}`)).json();
    assert.ok(sample.features.length);
    const [entry] = sample.features;
    entry.properties.label = 'я'.repeat(16 * 1024 * 1024);
    const large = JSON.stringify({ type: 'FeatureCollection', features: [entry] });
    assert.ok(Buffer.byteLength(large) > 32 * 1024 * 1024);
    const payloadFile = join(directory, 'large-dggs.json');
    await writeFile(payloadFile, large);
    const provider = docker('compose', '-p', project, 'ps', '-q', 'provider-grids').trim();
    const network = Object.keys(JSON.parse(docker('inspect', provider))[0].NetworkSettings.Networks)[0];
    const replacement = `${project}-dggs-boundary`;
    const waitForProvider = async () => {
      for (let attempt = 0; attempt < 60; attempt++) {
        const response = await request('/dggs/docs');
        await response.body?.cancel();
        if (response.status === 200) return;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.fail('DGGS provider is unavailable through Caddy');
    };
    docker('stop', provider);
    boundary.after(async () => {
      try {
        if (docker('ps', '-aq', '--filter', `name=^${replacement}$`).trim()) docker('rm', '-f', replacement);
      } finally {
        docker('start', provider);
        await waitForProvider();
      }
    });
    docker('run', '-d', '--name', replacement, '--network', network, '--network-alias', 'provider-grids',
      '--label', `com.docker.compose.project=${project}`, '--label', 'com.docker.compose.service=dggs-boundary',
      '--mount', `type=bind,src=${payloadFile},dst=/result.json,readonly`,
      '--mount', `type=bind,src=${resolve('tests/dggs-provider-fixture.py')},dst=/fixture.py,readonly`,
      '--entrypoint', 'python', image, '/fixture.py');
    await waitForProvider();
    for (const client of [await connectMcp(gateway), connectModernMcp(gateway)]) {
      const result = await client('tools/call', { name: 'query_zones', arguments: {
        publication_id: 'sparse', bbox: [12.28, 45.41, 12.36, 45.47], zone_level: 7,
      } });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      const { incomplete, url, message, features } = result.structuredContent;
      assert.equal(incomplete, true);
      assert.equal(features, undefined);
      assert.equal(url, `${gateway}${base}?bbox=12.28%2C45.41%2C12.36%2C45.47&zone-level=7&compact-zones=false&geometry=zone-region&f=geojson&limit=1000`);
      assert.match(message, /32 МиБ.*меньшие окна/);
    }
  });

  await t.test('zone geometries and depth-0 data preserve exact values in the supported range', async () => {
    const zone = await (await get(`${base}/${fixture.zero}`)).json();
    assert.equal(zone.id, fixture.zero);
    assert.equal(zone.level, 7);
    assert.deepEqual(zone.geometry, polygon(fixture.cells.sparse[fixture.zero]));
    const dataLink = zone.links.find(({ rel }) => rel === '[ogc-rel:dggrs-zone-data]');
    assert.equal(dataLink.href, gateway + `${base}/${fixture.zero}/data`);
    const bareData = await (await get(dataLink.href)).json();
    assert.deepEqual(bareData.depths, [0]);
    for (const [kind, tally, metric] of [['zero', 0, 0], ['null', null, null], ['positive', Number.MAX_SAFE_INTEGER, 4.25]]) {
      const data = await (await get(`${base}/${fixture[kind]}/data?zone-depth=0`)).json();
      assert.equal(data.zoneId, fixture[kind]);
      assert.deepEqual(data.depths, [0]);
      assert.deepEqual(data.values['sparse.tally'][0].data, [tally]);
      assert.deepEqual(data.values['sparse.metric'][0].data, [metric]);
      if (kind === 'null') assert.equal((await (await get(`${base}/${fixture.null}`)).json()).id, fixture.null);
    }
    assert.equal(await (await get(`${base}/${fixture.missing}/data?zone-depth=0`, 204)).text(), '');
    assert.equal(await (await get(`${base}/${fixture.missing}`, 204)).text(), '');
  });

  await t.test('complete bbox windows give all matching dense and sparse H3 polygons', async () => {
    const small = '12.28,45.41,12.36,45.47';
    const large = '11.8,45,12.9,45.9';
    for (const [collection, defaultCount] of [['dense', 1000], ['sparse', 36]]) {
      const ids = Object.keys(fixture.cells[collection]);
      for (const [bbox, limit, expected] of [[small, undefined, fixture.small[collection]], [large, 10000, ids]]) {
        const response = await get(`${zonesPath(collection)}?${bboxQuery(bbox, limit)}`);
        const result = await response.json();
        assert.equal(result.type, 'FeatureCollection');
        assert.deepEqual(result.features.map(({ properties }) => properties.zoneId).sort(), expected.toSorted());
        for (const { geometry, properties: { zoneId } } of result.features) {
          assert.deepEqual(geometry, polygon(fixture.cells[collection][zoneId]));
        }
      }
      const limited = await (await get(`${zonesPath(collection)}?${bboxQuery(large)}`)).json();
      assert.equal(limited.features.length, defaultCount);
    }
    await get(`${base}/${fixture.zero}/data?zone-depth=1`, 400);
    await get(`${base}/${fixture.zero}/data?zone-depth=0&properties=tally`, 400);
    const params = bboxQuery(small);
    params.delete('compact-zones');
    await get(`${base}?${params}`, 400);
    params.append('compact-zones', 'false');
    params.append('compact-zones', 'false');
    await get(`${base}?${params}`, 400);
    params.delete('compact-zones');
    params.append('compact-zones', 'false');
    params.set('bbox', '12.28,0,NaN,45.47');
    await get(`${base}?${params}`, 400);
    measureGateway('dggs', ['dense', 'sparse'].map((collection) => ({
      path: `${zonesPath(collection)}?${bboxQuery(large, 10000)}`,
      features: Object.keys(fixture.cells[collection]).length,
    })), gateway, tls ? join(directory, 'https-cert.pem') : undefined);
  });

  await t.test('canonical catalogs, Swagger, OpenAPI and collection routes obey access grants', async () => {
    const landing = await (await get('/dggs')).json();
    const apiLink = landing.links.find(({ rel }) => rel === 'service-desc').href;
    const docLink = landing.links.find(({ rel }) => rel === 'service-doc').href;
    assert.equal(apiLink, gateway + '/dggs/openapi');
    assert.equal(docLink, gateway + '/dggs/docs');
    assert.match(await (await get(docLink)).text(), /url: ['"]\/dggs\/openapi['"]/);
    const expectVisible = async (expected, headers) => {
      const catalog = await (await get('/dggs/collections?f=json', 200, headers)).json();
      assert.deepEqual(catalog.collections.map(({ id }) => id).sort(), expected.toSorted());
      const response = await get(apiLink, 200, headers);
      assert.match(response.headers.get('content-type'), /version=3\.1/);
      const api = await response.json();
      assert.deepEqual(api.servers, [{ url: gateway + '/dggs' }]);
      const ids = [...new Set(Object.keys(api.paths).map((path) => /^\/collections\/([^/]+)/.exec(path)?.[1]))];
      assert.deepEqual(ids.sort(), expected.toSorted());
      for (const id of expected) {
        const base = `/collections/${id}/dggs/h3/zones`;
        for (const suffix of ['', '/{zoneId}', '/{zoneId}/data']) {
          assert.ok(api.paths[base + suffix]?.get);
          if (id.endsWith('-grid')) assert.deepEqual(api.paths[base + suffix].get.security, [{ session: [] }, { bearer: [] }]);
        }
        const params = Object.fromEntries(api.paths[base].get.parameters.map(({ name, ...parameter }) => [name, parameter]));
        assert.equal(params.bbox.required, true);
        assert.equal(params['zone-level'].required, true);
        assert.equal(params['compact-zones'].required, true);
        assert.deepEqual(params['compact-zones'].schema.enum, [false]);
        assert.deepEqual(params.geometry.schema.enum, ['zone-region']);
        assert.deepEqual(params.f.schema.enum, ['geojson']);
        const depth = api.paths[base + '/{zoneId}/data'].get.parameters.find(({ name }) => name === 'zone-depth');
        assert.deepEqual(depth.schema, {
          type: 'string', pattern: '^[0-9]{1,2}(-[0-9]{1,2})?(,[0-9]{1,2}(-[0-9]{1,2})?)*$', default: '0',
        });
      }
    };
    const expectAccess = async (id, status, headers) => {
      const collection = collectionPath(id);
      const zone = `${zonesPath(id)}/${fixture.zero}`;
      for (const path of [collection, `${collection}/dggs/h3`, zone, `${zone}/data?zone-depth=0`,
        `${zonesPath(id)}?${bboxQuery('12.28,45.41,12.36,45.47')}`]) {
        await (await get(path, status, headers)).arrayBuffer();
      }
    };
    await expectVisible(['dense', 'sparse']);
    await expectAccess('sparse', 200);
    await expectAccess('registered-grid', 401);
    await expectAccess('private-grid', 401);
    const email = 'dggs-reader@example.test';
    const password = randomBytes(24).toString('hex');
    await register(email, password);
    const cookie = await signIn(email, password);
    const session = { Cookie: cookie };
    await expectVisible(['dense', 'sparse', 'registered-grid'], session);
    await expectAccess('registered-grid', 200, session);
    await expectAccess('private-grid', 403, session);

    cli('access', 'grant', 'private-grid', '--email', email);
    const token = await auth('tokens/create', { name: 'H3 client' }, cookie);
    assert.equal(token.status, 201);
    const bearer = { Authorization: `Bearer ${(await token.json()).secret}` };
    await expectVisible(['dense', 'sparse', 'registered-grid', 'private-grid'], bearer);
    await expectAccess('private-grid', 200, bearer);
    const flow = await startMcpAuthorization(`${gateway}/mcp`, 'http://127.0.0.1:8765/callback');
    const authorization = new URL(flow.authorizationUrl);
    const consent = new URLSearchParams(authorization.search);
    consent.set('decision', 'allow');
    const accepted = await request(authorization.pathname, {
      method: 'POST', redirect: 'manual', headers: { Origin: gateway, Cookie: cookie }, body: consent,
    });
    assert.equal(accepted.status, 303);
    const credentials = { Authorization: `Bearer ${(await flow.exchange(accepted.headers.get('Location'))).access_token}` };
    const mcpClients = [await connectMcp(gateway, credentials), connectModernMcp(gateway, credentials)];
    const data = (client, publication_id) => client('tools/call', { name: 'get_zone_data',
      arguments: { publication_id, zone_id: fixture.zero } });
    for (const client of mcpClients) {
      const read = (await data(client, 'private-grid')).structuredContent;
      assert.equal(read.zoneId, fixture.zero);
      assert.deepEqual(read.values['private-grid.tally'][0].data, [0]);
    }
    const origin = platform.cors.allowed_origins[0];
    const crossOriginPath = `${zonesPath('private-grid')}/${fixture.zero}/data?zone-depth=0`;
    const preflight = await request(crossOriginPath, { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization',
    } });
    assert.equal(preflight.status, 204);
    assert.equal(await preflight.text(), '');
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    const crossOrigin = await get(crossOriginPath, 200, { ...bearer, Origin: origin });
    assert.equal(crossOrigin.headers.get('access-control-allow-origin'), origin);
    await crossOrigin.arrayBuffer();

    const expectedCollection = gateway + collectionPath('private-grid');
    const collection = await (await get(expectedCollection + '?f=json', 200, bearer)).json();
    assert.equal(collection.id, 'private-grid');
    assert.equal(collection.title, platform.publications['private-grid'].title);
    assert.equal(collection.description, platform.publications['private-grid'].description);
    assert.deepEqual(collection.extent.spatial.bbox[0], platform.publications['private-grid'].extent);
    for (const { href } of collection.links) {
      assert.ok(href.startsWith(expectedCollection));
      await (await get(href, 200, bearer)).arrayBuffer();
      await (await get(href, 401)).arrayBuffer();
    }
    const grids = await (await get(expectedCollection + '/dggs', 200, bearer)).json();
    const h3 = grids.dggrs[0].links.find(({ rel }) => rel === 'self').href;
    const grid = await (await get(h3, 200, bearer)).json();
    assert.equal(grid.id, 'h3');
    assert.equal(grid.maxRefinementLevel, 7);
    for (const { uriTemplate } of grid.linkTemplates) {
      await (await get(uriTemplate.replace('{zoneId}', fixture.zero), 200, bearer)).arrayBuffer();
    }
    await get(`/dggs/dggs/h3/zones/${fixture.zero}/data?zone-depth=0`, 404, bearer);
    await get(`/dggs/dggs/h3/zones?${bboxQuery('12.28,45.41,12.36,45.47')}`, 404);
    for (const path of ['/openapi.json', '/dggs/openapi.json', '/dggs/dggs', '/tiles-api', '/collections/private-grid']) {
      await get(path, 404);
    }
    const container = docker('ps', '-q', '--filter', `label=com.docker.compose.project=${project}`,
      '--filter', 'label=com.docker.compose.service=provider-grids').trim();
    assert.ok(container);
    assert.equal(docker('port', container).trim(), '');
    const mounts = JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', container));
    const snapshots = mounts.filter(({ Destination }) => Destination.startsWith('/source/'));
    assert.equal(snapshots.length, 2);
    assert.ok(snapshots.every(({ RW }) => RW === false));
    cli('access', 'revoke', 'private-grid', '--email', email);
    await expectAccess('private-grid', 403, bearer);
    for (const client of mcpClients) {
      assert.deepEqual(await data(client, 'private-grid'), await data(client, 'never-published'));
      assert.equal((await data(client, 'registered-grid')).structuredContent.zoneId, fixture.zero);
    }
  });

  await t.test('CLI validates snapshots and switches and restores versions at the same URL', async () => {
    const rejectCandidate = async (reason) => rejectCli(6, reason, 'config', 'apply', (await plan()).planId);
    platform.sources.sparse.path = 'sparse-duplicate.parquet';
    await rejectCandidate(/Invalid DGGS snapshot 'sparse'/);
    platform.sources.sparse.path = 'sparse-int32.parquet';
    await rejectCandidate(/indicator types \(TINYINT, BIGINT, or DOUBLE\)/);
    platform.sources.sparse.path = 'sparse-reserved-column.parquet';
    platform.sources.sparse.properties = ['select', 'metric'];
    await rejectCandidate(/Invalid DGGS snapshot 'sparse'/);
    platform.sources.sparse.properties = ['tally', 'metric'];
    const changed = join(directory, 'sparse-changed.parquet');
    await copyFile(join(directory, 'sparse-v2.parquet'), changed);
    platform.sources.sparse.path = 'sparse-changed.parquet';
    const stale = await plan();
    await copyFile(join(directory, 'sparse-v1.parquet'), changed);
    rejectCli(6, /DGGS snapshot source 'sparse' changed after planning/, 'config', 'apply', stale.planId);
    assert.deepEqual((await readSnapshot()).values['sparse.tally'][0].data, [0]);

    platform.sources.sparse.path = 'sparse-v2.parquet';
    const next = await plan();
    cli('config', 'apply', next.planId);
    const current = await readSnapshot();
    assert.deepEqual(current.values['sparse.tally'][0].data, [9]);
    assert.deepEqual(current.values['sparse.metric'][0].data, [3.5]);
    const prior = join(directory, 'sparse-v1.parquet');
    // The stale-plan case left a byte-for-byte backup of the prior snapshot.
    try {
      await copyFile(join(directory, 'sparse-v2.parquet'), prior);
      rejectCli(2, /archived DGGS snapshot no longer matches/, 'config', 'plan', '--rollback-to', original.planId);
    } finally {
      await copyFile(changed, prior);
    }
    const rollback = cli('config', 'plan', '--rollback-to', original.planId);
    cli('config', 'apply', rollback.data.planId);
    assert.deepEqual((await readSnapshot()).values['sparse.tally'][0].data, [0]);
  });
});
