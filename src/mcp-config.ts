import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { crs84, publicationEntries, publicationUrl, type FeaturesConfig, type Publication } from './config.js';
import { matrixSet, vectorTileType } from './tiles-profile.js';

export const mcpReadPort = 2081;
export const mcpLoopbackBinds = ['127.0.0.1', '::1', '[::1]'];
export const getFeatureTool = 'get_feature';

export function publicationTools(protocol: Publication['protocol']) {
  return protocol === 'features' ? [getFeatureTool] : [];
}

export function mcpUrl(config: FeaturesConfig): string | null {
  const url = new URL('/mcp', config.publicUrl);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) return null;
  return url.href;
}

function protocolMetadata(config: FeaturesConfig, publication: Publication, url: string) {
  switch (publication.protocol) {
    case 'features':
      return { crs: publication.crs ?? [crs84], items_url: `${url}/items?f=json` };
    case 'maps':
      return { map_url: `${url}/map?f=png`, media_type: 'image/png' };
    case 'tiles':
      return { tilesets_url: `${url}/tiles?f=json`, tile_matrix_sets: [matrixSet], media_type: vectorTileType };
    case 'mvt':
      return { tilejson_url: url, ...(publication.maplibre && { style_url: `${url}/style.json` }) };
    case 'dggs':
      return { systems_url: `${url}/dggs`, systems: [{
        id: 'h3', url: `${url}/dggs/h3`, resolution: config.dggsSources?.[publication.source]?.resolution,
      }] };
  }
}

export function mcpPublications(config: FeaturesConfig) {
  return publicationEntries(config).filter(([, { access }]) => access === 'public').map(([id, publication]) => {
    const { title, protocol, provider, description, extent } = publication;
    const url = publicationUrl(config, id, publication);
    return { id, title, protocol, provider, url, description,
      protocol_metadata: { bbox: extent, ...protocolMetadata(config, publication, url) } };
  });
}

export interface McpConfiguration {
  origin: string;
  catalogVersion: 1;
  publications: ReturnType<typeof mcpPublications>;
}

export async function hasMcp(directory: string) {
  try {
    await access(join(directory, 'mcp.json'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
