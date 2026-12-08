import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { connectMcp, connectModernMcp, mcpInitialize, mcpRequest, mcpVersion, modernMcpRequest, responseMessage } from './mcp-client.mjs';

const gateway = process.env.GIS_TEST_PUBLIC_URL;

test('HTTP Features returns a GeoJSON page and a link to the next page', async () => {
  const items = `${gateway}/pygeoapi/features/collections/places/items`;
  const collection = await (await fetch(`${items}?f=json`)).json();
  assert.equal(collection.features.length, 3);
  const first = await (await fetch(`${items}?f=json&limit=2`)).json();
  assert.equal(first.type, 'FeatureCollection');
  assert.deepEqual(first.features, collection.features.slice(0, 2));
  const next = first.links.find(({ rel, type }) => rel === 'next' && type === 'application/geo+json');
  assert.ok(next, 'expected a GeoJSON next-page link');
  const last = await (await fetch(next.href)).json();
  assert.deepEqual(last.features, collection.features.slice(2));
  const subset = await (await fetch(`${items}?f=json&bbox=37.61,55.74,37.63,55.76`)).json();
  assert.deepEqual(subset.features.map(({ id }) => id), ['central']);
  const empty = await (await fetch(`${items}?f=json&bbox=0,0,1,1`)).json();
  assert.deepEqual(empty.features, []);
});

test('the public home page links to the configured MCP endpoint', async () => {
  const response = await fetch(gateway);
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes(`<a href="${gateway}/mcp">MCP</a>`));
  const otherHost = new URL(gateway);
  otherHost.hostname = '127.0.0.1';
  const unavailable = await fetch(otherHost);
  assert.equal(unavailable.status, 200);
  assert.doesNotMatch(await unavailable.text(), />MCP<\/a>/);
  assert.equal((await fetch(new URL('/mcp', otherHost))).status, 404);
});

test('the MCP catalog searches and filters public publications through the gateway', async () => {
  const request = await connectMcp(gateway);
  const list = (args) => request('tools/call', { name: 'list_publications', arguments: args });
  const publicCatalog = await list({
    query: 'PLACES', protocol: 'features', provider: 'file-features',
  });
  assert.deepEqual(publicCatalog.structuredContent, { publications: [{
    id: 'places', title: 'Example places', protocol: 'features', provider: 'file-features',
    url: `${gateway}/pygeoapi/features/collections/places`,
    protocol_root: `${gateway}/pygeoapi/features`,
  }], protocol_roots: [{
    protocol_root: `${gateway}/pygeoapi/features`,
    openapi_url: `${gateway}/pygeoapi/features/openapi?f=json`,
  }] });
  assert.deepEqual(publicCatalog.content, [{ type: 'text', text: JSON.stringify(publicCatalog.structuredContent) }]);
  for (const args of [{ query: 'elsewhere' }, { protocol: 'maps' }, { provider: 'other' }]) {
    assert.deepEqual((await list(args)).structuredContent, { publications: [], protocol_roots: [] });
  }
});

test('both MCP versions describe the same public publication and OpenAPI URL', async () => {
  const args = { name: 'describe_publication', arguments: { publication_id: 'places' } };
  const legacy = await connectMcp(gateway);
  const modern = connectModernMcp(gateway);
  const described = (await legacy('tools/call', args)).structuredContent;
  assert.deepEqual(described, {
    id: 'places', title: 'Example places', protocol: 'features', provider: 'file-features',
    url: `${gateway}/pygeoapi/features/collections/places`,
    protocol_root: `${gateway}/pygeoapi/features`,
    openapi_url: `${gateway}/pygeoapi/features/openapi?f=json`,
    description: 'Three point features for the local publication example.',
  });
  assert.deepEqual((await modern('tools/call', args)).structuredContent, described);
  const specification = await fetch(described.openapi_url);
  assert.equal(specification.status, 200);
  assert.ok((await specification.json()).paths['/collections/places/items']?.get);
  const objects = await fetch(`${described.url}/items?f=json&limit=1`);
  assert.equal(objects.status, 200);
  assert.equal((await objects.json()).features.length, 1);
});

test('MCP 2026-07-28 discovers both supported revisions through the public gateway', async () => {
  const response = await modernMcpRequest(gateway, 'server/discover');
  assert.equal(response.status, 200);
  assert.equal(response.headers.has('mcp-session-id'), false);
  const { result } = await response.json();
  assert.equal(result.resultType, 'complete');
  assert.deepEqual([...result.supportedVersions].sort(), ['2025-11-25', '2026-07-28']);
  assert.ok(result.capabilities.tools);
  assert.equal(result.capabilities.resources, undefined);
  assert.ok(Number.isInteger(result.ttlMs) && result.ttlMs >= 0);
  assert.ok(['public', 'private'].includes(result.cacheScope));
});

test('MCP 2026-07-28 lists catalog and template tools without opening a session', async () => {
  const request = async (method, params) => {
    const response = await modernMcpRequest(gateway, method, { params });
    assert.equal(response.status, 200);
    assert.equal(response.headers.has('mcp-session-id'), false);
    const text = await responseMessage(response);
    const { id, result } = JSON.parse(text);
    assert.equal(id, 1);
    assert.equal(result.resultType, 'complete');
    return { result, text };
  };
  const { result: listed } = await request('tools/list');
  assert.ok(Number.isInteger(listed.ttlMs) && listed.ttlMs >= 0);
  assert.ok(['public', 'private'].includes(listed.cacheScope));
  assert.deepEqual(listed.tools.map(({ name }) => name).sort(),
    ['describe_publication', 'get_web_map_template', 'list_publications']);
  const legacy = await connectMcp(gateway);
  assert.deepEqual(listed.tools, (await legacy('tools/list')).tools);
  const catalog = await request('tools/call', { name: 'list_publications' });
  assert.deepEqual(catalog.result.structuredContent.publications.map(({ id }) => id), ['places']);
});

test('MCP 2026-07-28 rejects inconsistent request metadata and unsupported versions', async () => {
  const cases = [
    ['tools/list', { headers: { 'Mcp-Protocol-Version': mcpVersion } }, -32020],
    ['tools/list', { headers: { 'Mcp-Method': 'server/discover' } }, -32020],
    ['tools/call', { params: { name: 'get_feature' }, headers: { 'Mcp-Name': 'list_publications' } }, -32020],
    ['tools/list', { params: { _meta: {} } }, -32602],
    ['tools/list', { version: '2099-01-01' }, -32022],
  ];
  for (const [method, options, code] of cases) {
    const response = await modernMcpRequest(gateway, method, options);
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.equal(error.code, code);
    if (code === -32022) {
      assert.deepEqual(error.data, { requested: '2099-01-01', supported: ['2026-07-28', '2025-11-25'] });
    }
  }
  const withoutHeaders = await mcpRequest(gateway, 'tools/list', {
    id: 1, params: { _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    } },
  });
  assert.equal(withoutHeaders.status, 400);
  assert.equal((await withoutHeaders.json()).error.code, -32020);
});

test('the applied deployment lets an anonymous MCP client discover and read a public feature', async () => {
  const request = await connectMcp(gateway);
  const { tools } = await request('tools/list');
  assert.ok(tools.some(({ name, inputSchema }) =>
    name === 'describe_publication' && inputSchema.required.includes('publication_id')));
  const listed = tools.find(({ name }) => name === 'list_publications');
  assert.equal(Object.hasOwn(listed.inputSchema.properties, 'operation'), false);
  const catalog = await request('tools/call', { name: 'list_publications' });
  assert.deepEqual(catalog.structuredContent.publications.map(({ id }) => id), ['places']);
  const response = await fetch(catalog.structuredContent.publications[0].url + '/items/central?f=json');
  assert.equal(response.status, 200);
  const read = await response.json();
  const { id, geometry, properties } = read;
  assert.equal(id, 'central');
  assert.deepEqual(geometry, { type: 'Point', coordinates: [37.62, 55.75] });
  assert.equal(properties.name, 'Central');
});

test('the operator can print the MCP URL for the confirmed deployment', () => {
  const result = spawnSync(process.execPath, ['dist/cli.js', 'mcp', 'url', '--json'], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout || result.stderr);
  assert.equal(JSON.parse(result.stdout).data.url, `${gateway}/mcp`);
});

test('an MCP client that only supports an unknown version cannot continue on that version', async () => {
  const unsupported = '2099-01-01';
  const initialize = await mcpInitialize(gateway, unsupported);
  assert.equal(initialize.status, 200);
  assert.equal(JSON.parse(await responseMessage(initialize)).result.protocolVersion, mcpVersion);
  const response = await mcpRequest(gateway, 'tools/list', { id: 2, version: unsupported });
  assert.equal(response.status, 400);
  assert.ok((await response.json()).error);
});

test('HTTP Features keeps encoded object IDs and large integer precision', async () => {
  const items = `${gateway}/pygeoapi/features/collections/places/items`;
  assert.equal((await fetch(`${items}/missing?f=json`)).status, 404);
  const east = await fetch(`${items}/area%2Feast?f=json`);
  assert.equal(east.status, 200);
  assert.equal((await east.json()).id, 'area/east');
  const central = await fetch(`${items}/central?f=json`);
  assert.equal(central.status, 200);
  assert.match(await central.text(), /"external_id"\s*:\s*9007199254740993\b/);
});
