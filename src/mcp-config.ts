import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { publicationEntries, publicationUrl, type FeaturesConfig } from './config.js';

export const mcpLoopbackBinds = ['127.0.0.1', '::1', '[::1]'];

export function mcpUrl(config: FeaturesConfig): string | null {
  const url = new URL('/mcp', config.publicUrl);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) return null;
  return url.href;
}

export function mcpPublications(config: FeaturesConfig) {
  return publicationEntries(config).map(([id, publication]) => {
    const { title, protocol, provider, description, extent, access } = publication;
    const url = publicationUrl(config, id, publication);
    return { id, title, protocol, provider, url, description, access,
      protocol_metadata: { bbox: extent, ...(protocol === 'mvt' && publication.maplibre && { style_url: `${url}/style.json` }) } };
  });
}

export interface McpConfiguration {
  origin: string;
  revision?: string;
  catalogVersion: 2;
  publications: ReturnType<typeof mcpPublications>;
  oauthResource?: string;
  registrationEnabled?: boolean;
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
