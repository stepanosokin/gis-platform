import { AsyncLocalStorage } from 'node:async_hooks';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { bearerAuthChallengeResponse, createMcpHandler, McpServer, OAuthError, OAuthErrorCode, ProtocolErrorCode,
  verifyBearerToken } from '@modelcontextprotocol/server';
import express from 'express';
import { catalogInstructions, registerCatalogTools } from './mcp-catalog.js';
import { registerFeatureResources, registerFeaturesTool, registerQueryFeaturesTool } from './mcp-features.js';
import { registerMapTool } from './mcp-maps.js';
import { registerTilesTools } from './mcp-tiles.js';
import { registerMartinTools } from './mcp-martin.js';
import { registerDggsTools } from './mcp-dggs.js';
import { registerAdapterTools } from './mcp-adapter.js';
import { mcpBearerToken, mcpIdentityPath, mcpProtectedResource, mcpReadScope } from './mcp-auth-contract.js';
import { readRuntimeSettings, signInResource, visiblePublications, webMapTemplatePublications,
  type RuntimeSettings } from './mcp-runtime.js';
import { codexCliLoginGuidance, registerMcpSignIn, signInCatalogGuidance, signInRequestPrompt } from './mcp-sign-in.js';
import { legacyToolChangeStream, limitToolStreams, toolChanges, type ToolAudience } from './mcp-notifications.js';
import { registerWebMapRoutes, registerWebMapTemplate } from './web-map.js';
import { mountPublicationReader } from './publication-reader-route.js';

// Refuse to start without a readable deployment manifest.
await readRuntimeSettings();
const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
mountPublicationReader(app);

const legacyVersion = '2025-11-25';
const supportedVersions = ['2026-07-28', legacyVersion];
const audienceContext = new AsyncLocalStorage<ToolAudience>();
const changes = toolChanges(authorize);
const maxToolStreams = 128;
const withToolStream = limitToolStreams(maxToolStreams);

async function unavailableToolName(era: 'modern' | 'legacy', request?: Request) {
  if (era === 'modern') {
    return request?.headers.get('Mcp-Method') === 'tools/call' ? request.headers.get('Mcp-Name') : undefined;
  }
  // The stateless SDK factory receives the forwarded request after size and era classification.
  const call = await request?.clone().json().catch(() => undefined);
  return call?.method === 'tools/call' ? call.params?.name : undefined;
}

const handler = createMcpHandler(async ({ era, authInfo, requestInfo }) => {
  const { settings } = audienceContext.getStore()!;
  const { reading, featuresLimits } = settings;
  const featureResourceAuthority = settings.featureResources ? new URL(settings.origin).host : undefined;
  const visible = visiblePublications(settings, authInfo);
  const signIn = signInResource(settings, visible);
  const registrationUrl = settings.resource && settings.registrationEnabled === true
    ? new URL('/account/register', settings.resource).href : undefined;
  const instructions = catalogInstructions(!!registrationUrl);
  const server = new McpServer({ name: 'GIS Platform', version: '0.1.0' }, {
    capabilities: { tools: { ...(settings.revision && { listChanged: true }) },
      ...(featureResourceAuthority && { resources: { listChanged: false } }) },
    supportedProtocolVersions: era === 'legacy' ? [legacyVersion] : supportedVersions,
    ...(settings.resource && { instructions: signIn ? `${instructions} ${signInRequestPrompt}` : instructions }),
  });
  const features = visible.filter(({ protocol }) => protocol === 'features');
  const proof = authInfo?.extra?.confirmation;
  const confirmation = typeof proof === 'string' ? proof : undefined;
  registerCatalogTools(server, visible, reading, {
    confirmation,
    signInGuidance: settings.resource && !authInfo ? signInCatalogGuidance(settings.resource, !!signIn) : undefined,
    catalogLoginGuidance: settings.resource && !authInfo ? codexCliLoginGuidance(settings.resource) : undefined,
    registrationUrl,
  });
  if (signIn) registerMcpSignIn(server, signIn, authInfo?.token);
  const webMaps = webMapTemplatePublications(settings, visible);
  if (webMaps.length) registerWebMapTemplate(server, webMaps, settings.origin);
  if (featureResourceAuthority) registerFeatureResources(server, features, featureResourceAuthority, confirmation);
  if (features.length) {
    registerFeaturesTool(server, features, confirmation, featureResourceAuthority);
    if (featuresLimits) registerQueryFeaturesTool(server, features, featuresLimits, confirmation);
  }
  const maps = visible.filter(({ protocol }) => protocol === 'maps');
  if (reading.mapsRead && maps.length) registerMapTool(server, maps, confirmation);
  const tiles = visible.filter(({ protocol }) => protocol === 'tiles');
  if (reading.tilesRead && tiles.length) registerTilesTools(server, tiles, confirmation);
  const mvt = visible.filter(({ protocol }) => protocol === 'mvt');
  if (reading.mvtRead && mvt.length) registerMartinTools(server, mvt, confirmation);
  const dggs = visible.filter(({ protocol }) => protocol === 'dggs');
  if (reading.dggsRead && dggs.length) registerDggsTools(server, dggs, confirmation);
  registerAdapterTools(server, visible, confirmation);
  const called = await unavailableToolName(era, requestInfo);
  if (typeof called === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(called) &&
      !Object.hasOwn(Object.prototype, called) && !server.toolInputSchemaJson(called)) {
    // Register only for this invocation. Hidden and unknown operation names share the same error.
    server.registerTool(called, {}, () => { throw new Error('Публикация не найдена'); });
  }
  return server;
}, { maxSubscriptions: maxToolStreams, bus: {
  // Confirmed deployments are the event source. The SDK stamps subscription IDs and filters events.
  publish() {},
  subscribe(listener) { return changes.subscribe(audienceContext.getStore()!, listener); },
} });

function resourceMetadata(settings: RuntimeSettings) {
  return new URL(mcpProtectedResource, settings.origin).href;
}

async function authorize(settings: RuntimeSettings, authorization: string, signal: AbortSignal) {
  if (!settings.resource || !mcpBearerToken(authorization)) {
    throw new OAuthError(OAuthErrorCode.InvalidToken, 'The access token is invalid.');
  }
  return verifyBearerToken(authorization, {
    expectedResource: settings.resource, requiredScopes: [mcpReadScope], resourceMetadataUrl: resourceMetadata(settings),
    verifier: {
      async verifyAccessToken(token) {
        const identity = await fetch(new URL(mcpIdentityPath, 'http://access:3000'), {
          headers: { Authorization: `Bearer ${token}` }, redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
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
}

const handleMcp = toNodeHandler({
  async fetch(request, options) {
    const settings = await readRuntimeSettings();
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== settings.origin) return new Response(null, { status: 403 });
    const legacy = request.method === 'GET' && settings.revision &&
      request.headers.get('MCP-Protocol-Version') === legacyVersion &&
      request.headers.get('Accept')?.includes('text/event-stream');
    if (request.method !== 'POST' && !legacy) return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    const authorization = request.headers.get('Authorization');
    const audience: ToolAudience = { settings, authorization: settings.resource ? authorization : null };
    if (audience.authorization !== null) {
      try {
        audience.authInfo = await authorize(settings, audience.authorization, request.signal);
        options = { ...options, authInfo: audience.authInfo };
      } catch (error) {
        if (error instanceof OAuthError) {
          return bearerAuthChallengeResponse(error, { resourceMetadataUrl: resourceMetadata(settings), requiredScopes: [mcpReadScope] });
        }
        return Response.json({ error: 'temporarily_unavailable' }, { status: 503 });
      }
    }
    if (legacy) return withToolStream(request.signal, () =>
      legacyToolChangeStream((emit) => changes.subscribe(audience, emit), request.signal));
    const route = () => audienceContext.run(audience, () => handler.fetch(request, options));
    const response = await (request.headers.get('Mcp-Method') === 'subscriptions/listen'
      ? withToolStream(request.signal, route) : route());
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

app.all('/mcp', handleMcp);
registerWebMapRoutes(app);

app.listen(3000, '0.0.0.0');
