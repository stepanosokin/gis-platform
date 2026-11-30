import { readFile } from 'node:fs/promises';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { bearerAuthChallengeResponse, createMcpHandler, McpServer, OAuthError, OAuthErrorCode, ProtocolErrorCode,
  verifyBearerToken } from '@modelcontextprotocol/server';
import express from 'express';
import { readFeaturesConfig } from './config.js';
import { mcpPublications, type McpConfiguration } from './mcp-config.js';
import { registerCatalogTools } from './mcp-catalog.js';
import { registerFeatureResources, registerFeaturesTool, registerQueryFeaturesTool } from './mcp-features.js';
import { registerMapTool } from './mcp-maps.js';
import { registerTilesTools } from './mcp-tiles.js';
import { registerMartinTools } from './mcp-martin.js';
import { registerDggsTools } from './mcp-dggs.js';
import { mcpBearerToken, mcpIdentityPath, mcpProtectedResource, mcpReadScope } from './mcp-auth-contract.js';

const settings = JSON.parse(await readFile('/etc/gis/mcp.json', 'utf8')) as
  McpConfiguration | { origin: string; catalogVersion?: undefined } |
  { origin: string; catalogVersion: 1; publications: Omit<McpConfiguration['publications'][number], 'access'>[] };
const { origin } = settings;
// Recovery can start a revision prepared before the catalog was introduced.
const publications = settings.catalogVersion === undefined
  ? mcpPublications({ ...(await readFeaturesConfig('/etc/gis/platform.yaml')).config, featuresLimits: undefined })
    .filter(({ access }) => access === 'public')
  : settings.catalogVersion === 1 ? settings.publications.map((publication) => ({ ...publication, access: 'public' as const }))
    : settings.publications;
publications.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
const resource = settings.catalogVersion === 2 && settings.oauthResource ? new URL(settings.oauthResource) : null;
const featuresLimits = settings.catalogVersion === 2 ? settings.featuresLimits : undefined;
const mapsRead = settings.catalogVersion === 2 && settings.mapsRead === true;
const tilesRead = settings.catalogVersion === 2 && settings.tilesRead === true;
const mvtRead = settings.catalogVersion === 2 && settings.mvtRead === true;
const dggsRead = settings.catalogVersion === 2 && settings.dggsRead === true;
const featureResourceAuthority = settings.catalogVersion === 2 && settings.featureResources ? new URL(origin).host : undefined;
const resourceMetadataUrl = new URL(mcpProtectedResource, origin).href;
const publicPublications = publications.filter(({ access }) => access === 'public');
const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const legacyVersion = '2025-11-25';
const supportedVersions = ['2026-07-28', legacyVersion];
const handler = createMcpHandler(({ era, authInfo }) => {
  const server = new McpServer({ name: 'GIS Platform', version: '0.1.0' }, {
    capabilities: { tools: {}, ...(featureResourceAuthority && { resources: { listChanged: false } }) },
    supportedProtocolVersions: era === 'legacy' ? [legacyVersion] : supportedVersions,
  });
  const allowed = authInfo?.extra?.allowed;
  const visible = allowed instanceof Set ? publications.filter(({ id }) => allowed.has(id)) : publicPublications;
  const features = visible.filter(({ protocol }) => protocol === 'features');
  const proof = authInfo?.extra?.confirmation;
  const confirmation = typeof proof === 'string' ? proof : undefined;
  registerCatalogTools(server, visible, { featuresQuery: Boolean(featuresLimits), mapsRead, tilesRead, mvtRead, dggsRead }, confirmation);
  if (featureResourceAuthority) registerFeatureResources(server, features, featureResourceAuthority, confirmation);
  if (features.length) {
    registerFeaturesTool(server, features, confirmation, featureResourceAuthority);
    if (featuresLimits) registerQueryFeaturesTool(server, features, featuresLimits, confirmation);
  }
  const maps = visible.filter(({ protocol }) => protocol === 'maps');
  if (mapsRead && maps.length) registerMapTool(server, maps, confirmation);
  const tiles = visible.filter(({ protocol }) => protocol === 'tiles');
  if (tilesRead && tiles.length) registerTilesTools(server, tiles, confirmation);
  const mvt = visible.filter(({ protocol }) => protocol === 'mvt');
  if (mvtRead && mvt.length) registerMartinTools(server, mvt, confirmation);
  const dggs = visible.filter(({ protocol }) => protocol === 'dggs');
  if (dggsRead && dggs.length) registerDggsTools(server, dggs, confirmation);
  return server;
});

const handleMcp = toNodeHandler({
  async fetch(request, options) {
    const authorization = request.headers.get('Authorization');
    if (resource && authorization !== null) {
      try {
        if (!mcpBearerToken(authorization)) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'The access token is invalid.');
        }
        const authInfo = await verifyBearerToken(authorization, {
          expectedResource: resource, requiredScopes: [mcpReadScope], resourceMetadataUrl,
          verifier: {
            async verifyAccessToken(token) {
              const identity = await fetch(new URL(mcpIdentityPath, 'http://access:3000'), {
                headers: { Authorization: `Bearer ${token}` }, redirect: 'error',
                signal: AbortSignal.any([request.signal, AbortSignal.timeout(3000)]),
              });
              if (identity.status === 401) {
                await identity.body?.cancel();
                throw new OAuthError(OAuthErrorCode.InvalidToken, 'The access token is invalid.');
              }
              if (!identity.ok) {
                await identity.body?.cancel();
                throw new Error('The authorization server is unavailable.');
              }
              const { clientId, resource, expiresAt, allowed, confirmation } = await identity.json();
              return { token, clientId, resource: new URL(resource), expiresAt, scopes: [mcpReadScope],
                extra: { allowed: new Set<string>(allowed), confirmation } };
            },
          },
        });
        options = { ...options, authInfo };
      } catch (error) {
        if (error instanceof OAuthError) {
          return bearerAuthChallengeResponse(error, { resourceMetadataUrl, requiredScopes: [mcpReadScope] });
        }
        return Response.json({ error: 'temporarily_unavailable' }, { status: 503 });
      }
    }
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
