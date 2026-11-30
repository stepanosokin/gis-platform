import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { connectMcp, mcpInitialize, mcpRequest, mcpVersion } from './mcp-client.mjs';

const gateway = process.env.GIS_TEST_PUBLIC_URL;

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
  assert.equal((await initialize.json()).result.protocolVersion, mcpVersion);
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
