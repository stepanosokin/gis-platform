import { readFile } from 'node:fs/promises';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, ProtocolErrorCode } from '@modelcontextprotocol/server';
import express from 'express';
import type { McpConfiguration } from './mcp-config.js';
import { registerFeaturesTool } from './mcp-features.js';

const { origin, publications } = JSON.parse(await readFile('/etc/gis/mcp.json', 'utf8')) as McpConfiguration;
const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const legacyVersion = '2025-11-25';
const supportedVersions = ['2026-07-28', legacyVersion];
const handler = createMcpHandler(({ era }) => {
  const server = new McpServer({ name: 'GIS Platform', version: '0.1.0' }, {
    capabilities: { tools: {} },
    supportedProtocolVersions: era === 'legacy' ? [legacyVersion] : supportedVersions,
  });
  server.registerTool('list_publications', {
    description: 'Перечислить публичные публикации OGC API — Features.',
    annotations: { readOnlyHint: true },
  }, () => {
    const result = { publications };
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  });
  if (publications.length) registerFeaturesTool(server, publications);
  return server;
});

const handleMcp = toNodeHandler({
  async fetch(request, options) {
    const response = await handler.fetch(request, options);
    const discovery = response.status === 200 && request.headers.get('Mcp-Method') === 'server/discover';
    if (!discovery && response.status !== 400) return response;
    if (!response.headers.get('Content-Type')?.startsWith('application/json')) return response;
    const message = await response.clone().json();

    // The SDK advertises only per-request revisions. Advertise both lifecycles on this URL.
    if (discovery && message.result?.supportedVersions) {
      message.result.supportedVersions = supportedVersions;
    } else if (message.error?.code === ProtocolErrorCode.UnsupportedProtocolVersion) {
      message.error.data.supported = supportedVersions;
    } else {
      return response;
    }
    const headers = new Headers(response.headers);
    headers.delete('Content-Length');
    return Response.json(message, { status: response.status, headers });
  },
});

app.all('/mcp', async (req, res) => {
  const requestOrigin = req.get('Origin');
  if (requestOrigin !== undefined && requestOrigin !== origin) {
    res.sendStatus(403);
    return;
  }
  if (req.method !== 'POST') {
    res.set('Allow', 'POST').sendStatus(405);
    return;
  }

  await handleMcp(req, res);
});

app.listen(3000, '0.0.0.0');
