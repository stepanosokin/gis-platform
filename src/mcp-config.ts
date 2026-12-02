import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { crs84, postgisSource, publicationEntries, publicationUrl, type FeaturesConfig, type Publication } from './config.js';
import { matrixSet, vectorTileType } from './tiles-profile.js';
import type { McpAdapterOperation } from './mcp-adapter-contract.js';

export const mcpReadPort = 2081;
export const mcpLoopbackBinds = ['127.0.0.1', '::1', '[::1]'];
export const getFeatureTool = 'get_feature';
export const queryFeaturesTool = 'query_features';
export const getMapTool = 'get_map';
export const describeTilesetTool = 'describe_tileset';
export const getTileTool = 'get_tile';
export const getTileJsonTool = 'get_tilejson';
export const getXyzTileTool = 'get_xyz_tile';
export const getZoneInfoTool = 'get_zone_info';
export const queryZonesTool = 'query_zones';
export const getZoneDataTool = 'get_zone_data';

type ReadingTools = { featuresQuery: boolean; mapsRead: boolean; tilesRead: boolean; mvtRead: boolean; dggsRead: boolean };

export function publicationTools(protocol: Publication['protocol'], tools: ReadingTools) {
  if (protocol === 'features') return [getFeatureTool, ...(tools.featuresQuery ? [queryFeaturesTool] : [])];
  if (protocol === 'tiles' && tools.tilesRead) return [describeTilesetTool, getTileTool];
  if (protocol === 'mvt' && tools.mvtRead) return [getTileJsonTool, getXyzTileTool];
  if (protocol === 'dggs' && tools.dggsRead) return [getZoneInfoTool, queryZonesTool, getZoneDataTool];
  return protocol === 'maps' && tools.mapsRead ? [getMapTool] : [];
}

export function mcpUrl(config: FeaturesConfig): string | null {
  const url = new URL('/mcp', config.publicUrl);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) return null;
  return url.href;
}

function protocolMetadata(config: FeaturesConfig, publication: Publication, url: string) {
  switch (publication.protocol) {
    case 'features': {
      const filters = ['bbox', ...(publication.time_field ? ['datetime'] : []),
        ...(postgisSource(config, publication.source) ? ['cql2_text', 'cql2_json'] : [])];
      return { crs: publication.crs ?? [crs84], items_url: `${url}/items?f=json`,
        ...(config.featuresLimits && { filters }) };
    }
    case 'maps':
      return { map_url: `${url}/map?f=png`, media_type: 'image/png' };
    case 'tiles':
      return { tilesets_url: `${url}/tiles?f=json`, tile_matrix_sets: [matrixSet], media_type: vectorTileType };
    case 'mvt':
      return { tilejson_url: url, ...(postgisSource(config, publication.source) && { media_type: vectorTileType }),
        ...(publication.maplibre && { style_url: `${url}/style.json` }) };
    case 'dggs':
      return { systems_url: `${url}/dggs`, systems: [{
        id: 'h3', url: `${url}/dggs/h3`, resolution: config.dggsSources?.[publication.source]?.resolution,
      }] };
  }
}

export function mcpPublications(config: FeaturesConfig) {
  return publicationEntries(config).map(([id, publication]) => {
    const { title, protocol, provider, description, extent, access } = publication;
    const url = publicationUrl(config, id, publication);
    const operations = config.providers?.[provider]?.mcp_adapter?.operations.filter((operation) => operation.protocol === protocol);
    return { id, title, protocol, provider, url, description, access,
      ...(operations?.length && { operations }),
      protocol_metadata: { bbox: extent, ...protocolMetadata(config, publication, url) } };
  });
}

export function publicationOperationPath(url: string, operation: McpAdapterOperation) {
  const collection = new URL(url).pathname;
  if (operation.read === 'publication_get') return `${collection}/${operation.path}`;
  return collection + (operation.read === 'features_items' ? '/items' : '');
}

export interface McpConfiguration {
  origin: string;
  revision?: string;
  catalogVersion: 2;
  publications: ReturnType<typeof mcpPublications>;
  adapters?: Record<string, McpAdapterOperation[]>;
  oauthResource?: string;
  registrationEnabled?: boolean;
  featuresLimits?: FeaturesConfig['featuresLimits'];
  mapsRead?: true;
  tilesRead?: true;
  mvtRead?: true;
  dggsRead?: true;
  featureResources?: true;
  webMaps?: true;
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
