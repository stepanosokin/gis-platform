import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { publicationEntries, publicationUrl, type FeaturesConfig } from './config.js';

export const mcpReadPort = 2081;
export const mcpLoopbackBinds = ['127.0.0.1', '::1', '[::1]'];

export function mcpUrl(config: FeaturesConfig): string | null {
  const url = new URL('/mcp', config.publicUrl);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) return null;
  return url.href;
}

export function mcpPublications(config: FeaturesConfig) {
  return publicationEntries(config).flatMap(([id, publication]) =>
    publication.access === 'public' && publication.protocol === 'features' ? [{
      id, title: publication.title, protocol: publication.protocol, provider: publication.provider,
      url: publicationUrl(config, id, publication),
    }] : []);
}

export interface McpConfiguration {
  origin: string;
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
