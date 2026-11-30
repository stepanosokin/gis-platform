import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { connectMcp, connectModernMcp, mcpInitialize, mcpRequest, mcpVersion, modernMcpRequest, responseMessage } from './mcp-client.mjs';

const gateway = process.env.GIS_TEST_PUBLIC_URL;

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
  assert.deepEqual((await list({
    query: 'PLACES', protocol: 'features', provider: 'file-features', operation: 'get_feature',
  })).structuredContent, { publications: [{
    id: 'places', title: 'Example places', protocol: 'features', provider: 'file-features',
    url: `${gateway}/pygeoapi/features/collections/places`,
  }] });
  for (const args of [{ query: 'elsewhere' }, { protocol: 'maps' }, { provider: 'other' }, { operation: 'get_map' }]) {
    assert.deepEqual((await list(args)).structuredContent, { publications: [] });
  }
});

test('both MCP versions describe the same public publication and applicable tools', async () => {
  const args = { name: 'describe_publication', arguments: { publication_id: 'places' } };
  const legacy = await connectMcp(gateway);
  const modern = connectModernMcp(gateway);
  const described = (await legacy('tools/call', args)).structuredContent;
  assert.deepEqual(described, {
    id: 'places', title: 'Example places', protocol: 'features', provider: 'file-features',
    url: `${gateway}/pygeoapi/features/collections/places`,
    description: 'Three point features for the local publication example.',
    protocol_metadata: {
      bbox: [37, 55, 40, 58],
      crs: ['http://www.opengis.net/def/crs/OGC/1.3/CRS84'],
      items_url: `${gateway}/pygeoapi/features/collections/places/items?f=json`,
    },
    tools: ['get_feature'],
  });
  assert.deepEqual((await modern('tools/call', args)).structuredContent, described);
});

test('MCP 2026-07-28 discovers both supported revisions through the public gateway', async () => {
  const response = await modernMcpRequest(gateway, 'server/discover');
  assert.equal(response.status, 200);
  assert.equal(response.headers.has('mcp-session-id'), false);
  const { result } = await response.json();
  assert.equal(result.resultType, 'complete');
  assert.deepEqual([...result.supportedVersions].sort(), ['2025-11-25', '2026-07-28']);
  assert.ok(result.capabilities.tools);
  assert.ok(Number.isInteger(result.ttlMs) && result.ttlMs >= 0);
  assert.ok(['public', 'private'].includes(result.cacheScope));
});

test('MCP 2026-07-28 lists tools and reads Features without opening a session', async () => {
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
  const read = (feature_id) => request('tools/call', {
    name: 'get_feature', arguments: { publication_id: 'places', feature_id },
  });
  const { result, text } = await read('central');
  const { id, geometry, properties } = result.structuredContent;
  assert.equal(id, 'central');
  assert.deepEqual(geometry, { type: 'Point', coordinates: [37.62, 55.75] });
  assert.equal(properties.name, 'Central');
  assert.match(text, /"structuredContent":\{.*"external_id":9007199254740993\b/);

  const { result: listed } = await request('tools/list');
  assert.ok(Number.isInteger(listed.ttlMs) && listed.ttlMs >= 0);
  assert.ok(['public', 'private'].includes(listed.cacheScope));
  const legacy = await connectMcp(gateway);
  assert.deepEqual(listed.tools, (await legacy('tools/list')).tools);
  const catalog = await request('tools/call', { name: 'list_publications' });
  assert.deepEqual(catalog.result.structuredContent.publications.map(({ id }) => id), ['places']);
  const { result: missing } = await read('missing');
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Объект не найден/);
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
    name === 'get_feature' && inputSchema.required.includes('publication_id')));
  const catalog = await request('tools/call', { name: 'list_publications' });
  assert.deepEqual(catalog.structuredContent.publications.map(({ id }) => id), ['places']);
  const read = await request('tools/call', {
    name: 'get_feature', arguments: { publication_id: 'places', feature_id: 'central' },
  });
  const { id, geometry, properties } = read.structuredContent;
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

test('MCP distinguishes a missing public feature from a missing publication and preserves IDs with slashes', async () => {
  const request = await connectMcp(gateway);
  const read = (publication_id, feature_id) => request('tools/call', { name: 'get_feature', arguments: { publication_id, feature_id } });
  const missing = await read('places', 'missing');
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Объект не найден/);
  assert.equal((await read('places', 'area/east')).structuredContent.id, 'area/east');
  const publication = await read('missing', 'central');
  assert.equal(publication.isError, true);
  assert.match(publication.content[0].text, /Публикация не найдена/);
});

test('MCP keeps the precision of a large integer property in structured GeoJSON', async () => {
  const request = await connectMcp(gateway);
  const result = await request('tools/call', {
    name: 'get_feature', arguments: { publication_id: 'places', feature_id: 'central' },
  }, 'text');
  assert.match(result, /"structuredContent":\{.*"external_id":9007199254740993\b/);
});
