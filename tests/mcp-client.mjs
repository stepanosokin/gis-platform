import assert from 'node:assert/strict';

export const mcpVersion = '2025-11-25';

export function mcpRequest(gateway, method, { id, params, version, session, headers } = {}) {
  return fetch(new URL('/mcp', gateway), {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
      ...(session && { 'MCP-Session-Id': session }),
      ...(version && { 'MCP-Protocol-Version': version }),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
}

export function mcpInitialize(gateway, protocolVersion = mcpVersion) {
  return mcpRequest(gateway, 'initialize', { id: 1, params: {
    protocolVersion, capabilities: {}, clientInfo: { name: 'gis-test', version: '1' },
  } });
}

export async function connectMcp(gateway) {
  const initialize = await mcpInitialize(gateway);
  assert.equal(initialize.status, 200);
  assert.equal((await initialize.json()).result.protocolVersion, mcpVersion);
  const connection = { version: mcpVersion, session: initialize.headers.get('mcp-session-id') };
  const ready = await mcpRequest(gateway, 'notifications/initialized', connection);
  assert.equal(ready.status, 202);
  assert.equal(await ready.text(), '');
  let id = 1;
  return async (method, params, format = 'json') => {
    const response = await mcpRequest(gateway, method, { ...connection, id: ++id, params });
    assert.equal(response.status, 200);
    if (format === 'text') return response.text();
    return (await response.json()).result;
  };
}
