import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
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

  const server = new McpServer({ name: 'GIS Platform', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.registerTool('list_publications', {
    description: 'Перечислить публичные публикации OGC API — Features.',
    annotations: { readOnlyHint: true },
  }, () => {
    const result = { publications };
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  });
  if (publications.length) registerFeaturesTool(server, publications);

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once('close', () => { void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
});

app.listen(3000, '0.0.0.0');
