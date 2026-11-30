import assert from 'node:assert/strict';

export const mcpVersion = '2025-11-25';
export const modernMcpVersion = '2026-07-28';

export function mcpRequest(gateway, method, { id, params, version, session, headers, timeout = 10_000 } = {}) {
  return fetch(new URL('/mcp', gateway), {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
      // Some calls immediately follow a config apply that recreates Caddy.
      Connection: 'close',
      ...(session && { 'MCP-Session-Id': session }),
      ...(version && { 'MCP-Protocol-Version': version }),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: AbortSignal.timeout(timeout),
  });
}

export function modernMcpRequest(gateway, method, { params, headers, timeout, version = modernMcpVersion } = {}) {
  const name = method === 'tools/call' ? params.name : method === 'resources/read' ? params.uri : undefined;
  return mcpRequest(gateway, method, {
    id: 1,
    version,
    timeout,
    headers: { 'Mcp-Method': method, ...(name !== undefined && { 'Mcp-Name': name }), ...headers },
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
      ...params,
    },
  });
}

export function connectModernMcp(gateway, headers, timeout) {
  return async (method, params, format = 'json') => {
    const response = await modernMcpRequest(gateway, method, { params, headers, timeout });
    assert.equal(response.status, 200);
    const message = await responseMessage(response);
    if (format === 'text') return message;
    const { result } = JSON.parse(message);
    assert.equal(result.resultType, 'complete');
    return result;
  };
}

export async function responseMessage(response) {
  const text = await response.text();
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) return text;
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart()).join('\n');
    if (data && Object.hasOwn(JSON.parse(data), 'id')) return data;
  }
  assert.fail('MCP response stream ended without a JSON-RPC response');
}

export function mcpInitialize(gateway, protocolVersion = mcpVersion) {
  return mcpRequest(gateway, 'initialize', { id: 1, params: {
    protocolVersion, capabilities: {}, clientInfo: { name: 'gis-test', version: '1' },
  } });
}

export async function connectMcp(gateway, headers, timeout) {
  const initialize = await mcpInitialize(gateway);
  assert.equal(initialize.status, 200);
  assert.equal(JSON.parse(await responseMessage(initialize)).result.protocolVersion, mcpVersion);
  const connection = { version: mcpVersion, session: initialize.headers.get('mcp-session-id') };
  const ready = await mcpRequest(gateway, 'notifications/initialized', connection);
  assert.equal(ready.status, 202);
  assert.equal(await ready.text(), '');
  let id = 1;
  return async (method, params, format = 'json') => {
    const response = await mcpRequest(gateway, method, { ...connection, id: ++id, params, headers, timeout });
    assert.equal(response.status, 200);
    const message = await responseMessage(response);
    if (format === 'text') return message;
    return JSON.parse(message).result;
  };
}
