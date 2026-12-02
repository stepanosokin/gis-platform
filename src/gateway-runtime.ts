import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { FeaturesConfig } from './config.js';
import { mcpPublications } from './mcp-config.js';
import { replaceStateFile } from './state-files.js';

export const gatewayAdminSocket = 'unix//tmp/gis-caddy.sock';
export const gatewayRuntimeConfig = 'gateway.Caddyfile';
export const caddyRoot = '/etc/caddy/gis';
export const liveGatewayFile = 'Caddyfile.runtime';

export function gatewayStateDirectory(revision: string) {
  return join(revision, '..', '..');
}

export function mcpRuntimeDirectory(revision: string) {
  return join(gatewayStateDirectory(revision), 'mcp-runtime');
}

export function caddyRuntimeDirectory(revision: string) {
  return join(gatewayStateDirectory(revision), 'gateway-runtime');
}

export function caddyRevisionRoot(revision: string) {
  return `/etc/caddy/versions/${basename(revision)}`;
}

export async function prepareLiveGateway(directory: string, tlsArchived: boolean) {
  const archived = await readFile(join(directory, 'Caddyfile'), 'utf8');
  let config = archived.replace(/(^[ \t]*root )\/etc\/caddy\/gis(?=\/|$)/gm, `$1${caddyRevisionRoot(directory)}`)
    .replace('admin off', `admin ${gatewayAdminSocket}`)
    .replace('reverse_proxy mcp:3000 {', 'reverse_proxy mcp:3000 {\n\t\t\tstream_close_delay 10m');
  if (tlsArchived) {
    const tls = `/etc/caddy/certificates/${basename(directory)}`;
    config = config.replace('/run/secrets/tls_cert /run/secrets/tls_key', `${tls}/cert.pem ${tls}/key.pem`);
  }
  await mkdir(caddyRuntimeDirectory(directory), { recursive: true, mode: 0o700 });
  await writeFile(join(directory, liveGatewayFile), config);
  return config;
}

export async function selectGatewayRuntime(config: FeaturesConfig, directory: string, tlsArchived: boolean) {
  const settings = JSON.parse(await readFile(join(directory, 'mcp.json'), 'utf8'));
  if (settings.catalogVersion === undefined) {
    // Very old manifests relied on a companion YAML; keep their original tools and public-only access.
    settings.catalogVersion = 2;
    settings.publications = mcpPublications(config).filter(({ access }) => access === 'public');
  }
  if (settings.oauthResource) settings.registrationEnabled = config.auth !== undefined && config.auth.registration_enabled !== false;
  settings.revision = basename(directory);
  const gateway = await prepareLiveGateway(directory, tlsArchived);
  await replaceStateFile(join(mcpRuntimeDirectory(directory), 'mcp.json'), JSON.stringify(settings));
  await replaceStateFile(join(caddyRuntimeDirectory(directory), gatewayRuntimeConfig), gateway);
}
