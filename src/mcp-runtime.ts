import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { readFeaturesConfig } from './config.js';
import type { ActiveState } from './configuration-state.js';
import { canonicalValue, operationInputSchema } from './mcp-adapter-contract.js';
import { adapterOperations } from './mcp-adapter.js';
import { mcpLoginTool } from './mcp-auth-contract.js';
import { mcpPublications, publicationTools, type McpConfiguration } from './mcp-config.js';
import { supportsWebMap, webMapTemplateTool } from './web-map-contract.js';

type PreviousPublication = Omit<McpConfiguration['publications'][number], 'access'>;
type Archived = { origin: string; revision?: string; catalogVersion?: undefined } |
  { origin: string; revision?: string; catalogVersion: 1; publications: PreviousPublication[] };

export type RuntimeSettings = Awaited<ReturnType<typeof loadSettings>>;
let cached: { fileId: string; settings: RuntimeSettings } | undefined;

async function loadSettings(raw: string) {
  const stored = JSON.parse(raw) as McpConfiguration | Archived;
  const settings: McpConfiguration = stored.catalogVersion === 2 ? stored : {
    origin: stored.origin, revision: stored.revision, catalogVersion: 2,
    publications: stored.catalogVersion === 1
      ? stored.publications.map((publication) => ({ ...publication, access: 'public' }))
      : mcpPublications({ ...(await readFeaturesConfig('/etc/gis/platform.yaml')).config, featuresLimits: undefined })
        .filter(({ access }) => access === 'public'),
  };
  const adapters = new Map(Object.entries(settings.adapters ?? {}));
  settings.publications = settings.publications.map((publication) => ({ ...publication,
    operations: adapters.get(publication.provider)?.filter((operation) => operation.protocol === publication.protocol)
      ?? publication.operations,
  })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const resource = settings.oauthResource ? new URL(settings.oauthResource) : null;
  const publicPublications = settings.publications.filter(({ access }) => access === 'public');
  const reading = { featuresQuery: Boolean(settings.featuresLimits), mapsRead: settings.mapsRead === true,
    tilesRead: settings.tilesRead === true, mvtRead: settings.mvtRead === true, dggsRead: settings.dggsRead === true };
  return { ...settings, reading, resource, publicPublications };
}

export async function readRuntimeSettings() {
  const path = '/etc/gis/mcp.json';
  const file = await stat(path, { bigint: true });
  const fileId = `${file.ino}:${file.mtimeNs}:${file.size}`;
  if (cached?.fileId === fileId) return cached.settings;
  const raw = await readFile(path, 'utf8');
  const settings = await loadSettings(raw);
  cached = { fileId, settings };
  return settings;
}

export async function confirmedRuntimeSettings() {
  const status = JSON.parse(await readFile('/etc/gis-status/active.json', 'utf8')) as ActiveState;
  if (status.phase || status.pendingPlanId || !status.planId) return undefined;
  const settings = await readRuntimeSettings();
  return settings.revision === status.planId ? settings : undefined;
}

export function visiblePublications(settings: RuntimeSettings, authInfo?: AuthInfo) {
  const allowed = authInfo?.extra?.allowed;
  return allowed instanceof Set ? settings.publications.filter(({ id }) => allowed.has(id)) : settings.publicPublications;
}

export function webMapPublications(settings: RuntimeSettings) {
  return settings.webMaps ? settings.publicPublications.filter(({ protocol }) => supportsWebMap(protocol)) : [];
}

export function webMapTemplatePublications(settings: RuntimeSettings, visible: McpConfiguration['publications']) {
  // An archived custom adapter can predate the reserved tool name.
  return visible.some(({ operations }) => operations?.some(({ name }) => name === webMapTemplateTool))
    ? [] : visible.filter(({ protocol }) => settings.webMaps && supportsWebMap(protocol));
}

export function signInResource(settings: RuntimeSettings, visible: McpConfiguration['publications']) {
  // Keep the existing adapter operation for callers who can see it.
  return visible.some(({ operations }) => operations?.some(({ name }) => name === mcpLoginTool))
    ? null : settings.resource;
}

export function toolRegistryFingerprint(settings: RuntimeSettings, authInfo?: AuthInfo) {
  const visible = visiblePublications(settings, authInfo);
  const builtIn = [...new Set([
    ...visible.flatMap(({ protocol }) => publicationTools(protocol, settings.reading)),
    ...(webMapTemplatePublications(settings, visible).length ? [webMapTemplateTool] : []),
    ...(signInResource(settings, visible) ? [mcpLoginTool] : []),
  ])].sort();
  const adapters = [...adapterOperations(visible).entries()].map(([name, entries]) => {
    const { operation } = entries[0]!;
    return [name, operation.description, operationInputSchema(operation), operation.output_schema];
  }).sort(([a], [b]) => String(a) < String(b) ? -1 : 1);
  return createHash('sha256').update(JSON.stringify(canonicalValue({ builtIn, adapters }))).digest('hex');
}
