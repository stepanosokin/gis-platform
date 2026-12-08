import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { connectMcp, connectModernMcp, mcpVersion, modernMcpVersion } from './mcp-client.mjs';
import { runQgisExportProcess } from './qgis-export-process.mjs';

const gateway = process.env.GIS_TEST_PUBLIC_URL;
const results = process.env.GIS_TEST_RESULTS;
const project = process.env.COMPOSE_PROJECT_NAME;
const database = `${project}-export-postgis`;
const total = 100_000;
const collections = ['points', 'polygons'];
const pageSizes = [1000, 10_000];
const runAsync = promisify(execFile);

function run(executable, args, input) {
  const result = spawnSync(executable, args, { input, encoding: 'utf8', windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

const docker = (...args) => run('docker', args);
const cli = (...args) => JSON.parse(run(process.execPath, ['dist/cli.js', 'config', ...args, '--json'])).data;

async function provision(t) {
  const network = `${project}_default`;
  const password = randomBytes(24).toString('hex');
  const passwordFile = join(results, 'export-postgres-password');
  await writeFile(passwordFile, password, { mode: 0o600 });
  docker('network', 'create', '--label', `com.docker.compose.project=${project}`,
    '--label', 'com.docker.compose.network=default', network);
  t.after(() => {
    try {
      const owned = docker('ps', '--all', '--quiet', '--filter', `name=^/${database}$`,
        '--filter', `label=com.docker.compose.project=${project}`);
      if (owned) docker('rm', '-f', '-v', owned);
    } finally {
      docker('compose', '-p', project, 'down', '--remove-orphans', '--volumes');
    }
  });
  docker('run', '-d', '--name', database, '--network', network, '--network-alias', 'export-postgis',
    '--label', `com.docker.compose.project=${project}`,
    '--mount', `type=bind,src=${passwordFile},dst=/run/secrets/password,readonly`,
    '-e', 'POSTGRES_PASSWORD_FILE=/run/secrets/password', 'postgis/postgis:18-3.6');
  for (let attempt = 0; ; attempt++) {
    const ready = spawnSync('docker', ['exec', database, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
      { windowsHide: true, encoding: 'utf8' });
    assert.ifError(ready.error);
    if (ready.status === 0) break;
    assert.ok(attempt < 40, 'Temporary export PostGIS did not start');
    await setTimeout(500);
  }
  run('docker', ['exec', '-i', database, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres'], `
    CREATE EXTENSION IF NOT EXISTS postgis;
    CREATE ROLE export_reader LOGIN PASSWORD '${password}';
    CREATE SCHEMA export;
    CREATE TABLE export.points (
      id text PRIMARY KEY, source_id text NOT NULL, geom geometry(Point, 4326) NOT NULL
    );
    CREATE TABLE export.polygons (
      id text PRIMARY KEY, source_id text NOT NULL, geom geometry(Polygon, 4326) NOT NULL
    );
    INSERT INTO export.points
      SELECT 'points-' || lpad(i::text, 6, '0'), 'points-' || lpad(i::text, 6, '0'),
        ST_SetSRID(ST_MakePoint(30 + (i % 500) * .001, 50 + (i / 500) * .001), 4326)
      FROM generate_series(1, ${total}) AS i;
    INSERT INTO export.polygons
      SELECT 'polygons-' || lpad(i::text, 6, '0'), 'polygons-' || lpad(i::text, 6, '0'),
        ST_MakeEnvelope(x, y, x + .0004, y + .0004, 4326)
      FROM (
        SELECT i, 30 + (i % 500) * .001 AS x, 50 + (i / 500) * .001 AS y
        FROM generate_series(1, ${total}) AS i
      ) AS grid;
    GRANT USAGE ON SCHEMA export TO export_reader;
    GRANT SELECT ON ALL TABLES IN SCHEMA export TO export_reader;
    ANALYZE export.points;
    ANALYZE export.polygons;
  `);
  const configuration = {
    schema_version: 1, server: { host: 'localhost', port: Number(new URL(gateway).port) },
    postgis_connections: { export: { host: 'export-postgis', database: 'postgres', user: 'export_reader',
      password_file: passwordFile } },
    sources: Object.fromEntries(collections.map((id) => [id, { type: 'postgis', connection: 'export',
      schema: 'export', relation: id, id_field: 'id', geometry_field: 'geom', max_lag_seconds: 0 }])),
    providers: { export: { type: 'pygeoapi' } },
    publications: Object.fromEntries(collections.map((id) => [id, { source: id, provider: 'export',
      protocol: 'features', access: 'public', title: id, description: 'Deterministic export fixture.',
      extent: [30, 50, 31, 51] }])),
  };
  const file = join(results, 'export.yaml');
  await writeFile(file, stringify(configuration));
  cli('validate', file);
  const { planId } = cli('plan', file);
  cli('apply', planId);
}

async function measureMemory(action) {
  const containers = Object.fromEntries(['caddy', 'mcp', 'pygeoapi'].map((service) => [
    service, docker('compose', '-p', project, 'ps', '-q', service),
  ]));
  containers.postgis = database;
  const peak_bytes_by_service = {};
  let peak_total_bytes = 0;
  let samples = 0;
  let running = true;
  async function sample() {
    const values = await Promise.all(Object.entries(containers).map(async ([service, container]) => {
      const { stdout } = await runAsync('docker', ['exec', container, 'cat', '/sys/fs/cgroup/memory.current'],
        { windowsHide: true, timeout: 5000 });
      const bytes = Number(stdout.trim());
      assert.ok(Number.isSafeInteger(bytes) && bytes > 0, 'Expected cgroup v2 memory.current bytes');
      peak_bytes_by_service[service] = Math.max(peak_bytes_by_service[service] ?? 0, bytes);
      return bytes;
    }));
    peak_total_bytes = Math.max(peak_total_bytes, values.reduce((sum, bytes) => sum + bytes, 0));
    samples++;
  }
  await sample();
  const sampling = (async () => {
    while (running) {
      await sample();
      if (running) await setTimeout(250);
    }
  })();
  // The final await propagates sampling errors without unhandled rejections during a long export.
  void sampling.catch(() => {});
  let report;
  try {
    report = await action();
  } finally {
    running = false;
    await sampling;
  }
  return { ...report, memory: { samples, peak_total_bytes, peak_bytes_by_service } };
}

async function exportHttp(version, collection, limit) {
  const client = await (version === mcpVersion ? connectMcp : connectModernMcp)(gateway, undefined, 40_000);
  const description = await client('tools/call', {
    name: 'describe_publication', arguments: { publication_id: collection },
  });
  assert.equal(description.isError, undefined, 'describe_publication failed');
  const endpoint = new URL(description.structuredContent.url + '/items');
  assert.equal(endpoint.origin, gateway);
  const expected = new Set(Array.from({ length: total }, (_, i) =>
    collection + '-' + String(i + 1).padStart(6, '0')));
  const started = performance.now();
  const pages = [];
  let url = new URL(endpoint);
  url.search = new URLSearchParams({ f: 'json', limit });
  const visited = new Set();
  const geometry = collection === 'points' ? 'Point' : 'Polygon';
  for (;;) {
    assert.equal(url.origin, endpoint.origin);
    assert.equal(url.pathname, endpoint.pathname);
    assert.ok(!visited.has(url.href), 'The HTTP next link must advance the export');
    visited.add(url.href);
    const response = await fetch(url, { signal: AbortSignal.timeout(40_000) });
    assert.equal(response.status, 200);
    const payload = await response.text();
    const received_ms = performance.now() - started;
    const page = JSON.parse(payload);
    assert.equal(page.type, 'FeatureCollection');
    assert.ok(page.features.length <= limit, 'An HTTP page exceeded the requested item limit');
    for (const feature of page.features) {
      assert.ok(expected.delete(feature.id), 'HTTP exported an unexpected or duplicate ID');
      assert.equal(feature.geometry?.type, geometry);
    }
    pages.push({ objects: page.features.length, utf8_bytes: Buffer.byteLength(payload), received_ms });
    const next = page.links?.find(({ rel }) => rel === 'next');
    if (!next) break;
    assert.ok(page.features.length > 0, 'An HTTP page with a next link must contain features');
    url = new URL(next.href, url);
  }
  assert.equal(expected.size, 0, 'HTTP export missed IDs');
  return { client: 'HTTP via MCP', protocol_version: version, objects: total, pages,
    first_page_ms: pages[0].received_ms, total_ms: performance.now() - started };
}

async function exportQgis(collection, limit) {
  const profile = join(results, `qgis-${collection}-${limit}`);
  const output = join(results, `qgis-${collection}-${limit}.json`);
  const executable = process.env.GIS_TEST_QGIS_PYTHON ?? (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA, 'Programs/OSGeo4W/bin/python-qgis-ltr.bat') : 'python3');
  const script = resolve('tests/features-export-qgis.py');
  const env = { ...process.env, QT_QPA_PLATFORM: 'offscreen', QGIS_CUSTOM_CONFIG_PATH: profile,
    GIS_TEST_QGIS_PYTHON: executable, GIS_TEST_EXPORT_QGIS_SCRIPT: script, GIS_TEST_EXPORT_QGIS_RESULT: output,
    GIS_TEST_EXPORT_COLLECTION: collection, GIS_TEST_EXPORT_PAGE_SIZE: String(limit), GIS_TEST_EXPORT_COUNT: String(total) };
  await mkdir(profile, { recursive: true });
  const windowsBatch = process.platform === 'win32' && /\.(?:bat|cmd)$/i.test(executable);
  const command = windowsBatch ? 'powershell.exe' : executable;
  const args = windowsBatch ? ['-NoProfile', '-NonInteractive', '-Command',
    '& $env:GIS_TEST_QGIS_PYTHON $env:GIS_TEST_EXPORT_QGIS_SCRIPT; exit $LASTEXITCODE'] : [script];
  await runQgisExportProcess(command, args, env);
  const report = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(report.objects, total);
  assert.ok(report.pages.every(({ objects, requested_limit }) =>
    requested_limit === limit && objects <= limit), 'QGIS requested an unexpected page size');
  return report;
}

test('export all point and polygon IDs through HTTP after MCP discovery and through QGIS', async (t) => {
  await provision(t);
  const runs = [];
  for (const collection of collections) {
    for (const requested_page_size of pageSizes) {
      for (const [client, read] of [
        ['QGIS', exportQgis],
        [mcpVersion, exportHttp.bind(null, mcpVersion)],
        [modernMcpVersion, exportHttp.bind(null, modernMcpVersion)],
      ]) {
        await t.test(`${collection} via ${client} with pages of ${requested_page_size}`, async () => {
          const report = await measureMemory(() => read(collection, requested_page_size));
          runs.push({ collection, requested_page_size, ...report });
        });
      }
    }
  }
  await writeFile(join(results, 'features-export.json'), JSON.stringify({
    node_version: process.version,
    complete: runs.length === 12,
    memory_measurement: 'Observed peak during the whole client run including setup and shutdown. Samples read cgroup v2 memory.current with a 250 ms pause between Docker calls.',
    runs,
  }, null, 2));
  assert.equal(runs.length, 12);
});
