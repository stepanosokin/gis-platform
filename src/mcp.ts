import { readFile } from 'node:fs/promises';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, ProtocolErrorCode } from '@modelcontextprotocol/server';
import express from 'express';
import { readFeaturesConfig } from './config.js';
import { mcpPublications, type McpConfiguration } from './mcp-config.js';
import { registerCatalogTools } from './mcp-catalog.js';
import { registerFeaturesTool } from './mcp-features.js';

const settings = JSON.parse(await readFile('/etc/gis/mcp.json', 'utf8')) as
  McpConfiguration | { origin: string; catalogVersion?: undefined };
const { origin } = settings;
// Recovery can start a revision prepared before the catalog was introduced.
const publications = settings.catalogVersion === undefined
  ? mcpPublications((await readFeaturesConfig('/etc/gis/platform.yaml')).config)
  : settings.publications;
publications.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
const features = publications.filter(({ protocol }) => protocol === 'features');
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
  registerCatalogTools(server, publications);
  if (features.length) registerFeaturesTool(server, features);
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
