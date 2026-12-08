import { builtInProviderId, builtInProviderRoot, configuredProviders, protocolOpenApiUrl, providerRouteOwner, providerRoutes, publicationEntries, publicationRoot, publicationUrl,
  type FeaturesConfig, type Provider, type Publication } from './config.js';
import { publicationAccess, type PublicationReader } from './publication-access.js';
import { mcpUrl } from './mcp-config.js';
import { escapeHtml, navigationScriptSource, platformNavigation, type Navigation } from './platform-navigation.js';

interface ProtocolPage {
  protocol: Publication['protocol'];
  url?: string;
  openApiUrl?: string | null;
  secondary?: boolean;
}

interface LandingPublication {
  id: string;
  title: string;
  url: string;
  access: Publication['access'];
  openApiUrl?: string | null;
  // Saved landing data from earlier revisions may lack these display fields.
  providerLabel?: string;
  protocol?: Publication['protocol'];
}

export interface Landing {
  origin: string;
  accounts: boolean;
  registrationEnabled?: boolean;
  mcpUrl?: string | null;
  providers: { id: string; url?: string; pages: ProtocolPage[] }[];
  publications: LandingPublication[];
}

const providerNames: Record<Provider['type'], string> = {
  pygeoapi: 'pygeoapi',
  martin: 'Martin',
  pydggsapi: 'pyDGGSAPI',
};

const protocolStandards: Record<Publication['protocol'], { name: string; url: string }> = {
  features: { name: 'OGC API – Features', url: 'https://www.ogc.org/standards/ogcapi-features/' },
  maps: { name: 'OGC API – Maps', url: 'https://www.ogc.org/standards/ogcapi-maps/' },
  tiles: { name: 'OGC API – Tiles', url: 'https://www.ogc.org/standards/ogcapi-tiles/' },
  dggs: { name: 'OGC API – Discrete Global Grid Systems (DGGS)', url: 'https://www.ogc.org/standards/dggs/' },
  mvt: { name: 'Веб-тайлы XYZ (TileJSON)', url: 'https://github.com/mapbox/tilejson-spec' },
};

export function landingFor(config: FeaturesConfig): Landing {
  const entries = publicationEntries(config);
  const builtIn = builtInProviderId(config);
  const builtInRoot = builtInProviderRoot(config);
  const instances = configuredProviders(config);
  const providers: Landing['providers'] = Object.keys(instances).map((id) => ({ id, pages: [],
    ...(id === builtIn && builtInRoot && { url: new URL(builtInRoot, config.publicUrl).href }) }));
  const openApiUrls = new Map<string, string | null>();
  for (const [root, route] of providerRoutes(config)) {
    const { protocol } = route;
    const openApiUrl = protocolOpenApiUrl(new URL(root, config.publicUrl), route);
    openApiUrls.set(root, openApiUrl);
    const firstPublication = protocol === 'tiles'
      ? entries.find(([, publication]) => publicationRoot(config, publication) === root)?.[1] : undefined;
    const owner = providerRouteOwner(route, firstPublication) ?? builtIn;
    let path: string | undefined = `${root}?f=html`;
    if (protocol === 'dggs') path = `${root}/docs`;
    if (protocol === 'mvt') path = openApiUrl ? root : undefined;
    const url = path && new URL(path, config.publicUrl).href;
    for (const provider of providers) {
      if (provider.id === owner || route.ids.includes(provider.id)) {
        provider.pages.push({ protocol, openApiUrl, url, secondary: provider.id !== owner });
      }
    }
  }
  return { origin: new URL(config.publicUrl).origin, accounts: Boolean(config.auth),
    registrationEnabled: config.auth?.registration_enabled, mcpUrl: mcpUrl(config), providers,
    publications: entries.map(([id, publication]) => {
      const { provider, protocol, title, access } = publication;
      const instance = instances[provider];
      const providerLabel = instance ? `${providerNames[instance.type]} (${provider})` : provider;
      return { id, title, access, providerLabel, protocol, url: publicationUrl(config, id, publication),
        openApiUrl: openApiUrls.get(publicationRoot(config, publication)) };
    }) };
}

export const landingPolicy = `default-src 'none'; script-src ${navigationScriptSource}; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'`;

const link = (url: string, label: string) => `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`;
const label = (name: string, url?: string) => url ? link(url, name) : escapeHtml(name);
function protocolLabel(protocol?: Publication['protocol']) {
  if (!protocol) return '';
  const { name, url } = protocolStandards[protocol];
  const standard = link(url, name);
  if (protocol !== 'mvt') return standard;
  return `${standard}<br>${link('https://github.com/mapbox/vector-tile-spec', 'Mapbox Vector Tile (MVT)')} или растровые тайлы`;
}

interface CatalogRow {
  title: string;
  openApiUrl?: string | null;
  kind?: 'provider' | 'protocol';
  details?: string[];
}

const catalogRow = ({ title, openApiUrl, kind, details = [] }: CatalogRow) =>
  `<tr${kind ? ` class="${kind}"` : ''}><th scope="row">${title}</th>${details.map((cell) => `<td>${cell}</td>`).join('')}<td>${
    openApiUrl ? link(openApiUrl, 'OpenAPI') : ''}</td></tr>`;
const catalogTable = (headingId: string, columns: string[], rows: string[], empty: string) => rows.length
  ? `<table aria-labelledby="${headingId}"><colgroup><col span="${columns.length - 1}"><col class="openapi-column"></colgroup>
<thead><tr>${columns.map((name) => `<th scope="col">${name}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`
  : `<p>${empty}</p>`;

export function landingPage(landing: Landing, reader: PublicationReader | null = null, showMcp = false,
  user?: NonNullable<Navigation['accounts']>['user']) {
  const accounts = platformNavigation({ path: '/', accountOrigin: landing.origin, accounts: landing.accounts
    ? { registrationEnabled: landing.registrationEnabled !== false, user } : undefined });
  const providers = landing.providers.flatMap(({ id, url, pages }) => {
    const [firstPage] = pages;
    const singlePage = pages.length === 1 && firstPage && firstPage.protocol !== 'mvt' && !firstPage.secondary
      ? firstPage.url : undefined;
    const schemas = [...new Set(pages.flatMap(({ openApiUrl }) => openApiUrl ? [openApiUrl] : []))];
    return [catalogRow({ title: label(id, url ?? singlePage), openApiUrl: schemas.length === 1 ? schemas[0] : null, kind: 'provider' }),
      ...pages.map(({ protocol, url, openApiUrl }) => catalogRow({ title: label(protocol, url), openApiUrl, kind: 'protocol' }))];
  });
  const publications = landing.publications.flatMap(({ id, title, url, access, openApiUrl, providerLabel, protocol }) =>
    publicationAccess(access, id, reader) === 200
      ? [catalogRow({ title: link(url, title), openApiUrl, details: [escapeHtml(providerLabel ?? ''), protocolLabel(protocol)] })]
      : []);
  const mcp = showMcp && landing.mcpUrl ? `<p>${link(landing.mcpUrl, 'MCP')}</p>` : '';
  return page('GIS Platform', `${accounts}${mcp}<section><h2 id="providers">Сервис-провайдеры</h2>
${catalogTable('providers', ['Название', 'OpenAPI'], providers, 'Экземпляров пока нет.')}</section>
<section><h2 id="publications">Публикации</h2>
${catalogTable('publications', ['Название', 'Провайдер', 'Протокол', 'OpenAPI'], publications, 'Доступных публикаций пока нет.')}</section>`);
}

function page(title: string, content: string) {
  const heading = escapeHtml(title);
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading}</title><style>
body{margin:0;background:#f4f6f5;color:#172822;font:1rem/1.5 system-ui,sans-serif}
main{max-width:44rem;margin:3rem auto;padding:0 1.25rem} h1{line-height:1.15} h2{margin-top:2rem}
nav{display:flex;align-items:center;gap:1rem;flex-wrap:wrap} a{color:#215e4e} nav button{font:inherit;cursor:pointer}
table{width:100%;table-layout:fixed;border-collapse:collapse}
.openapi-column{width:6rem}
th,td{padding:.45rem .5rem;border-bottom:1px solid #d5dfda;vertical-align:top;overflow-wrap:anywhere}
th{text-align:left} tr>:last-child{text-align:right}
tbody th{font-weight:400} tr.provider th{font-weight:600} tr.protocol th{padding-inline-start:1.5rem}
@media(max-width:36rem){
  main{padding-inline:.75rem}
  table[aria-labelledby="publications"]{font-size:.875rem}
  table[aria-labelledby="publications"] .openapi-column{width:4rem}
  table[aria-labelledby="publications"] :is(th,td){padding-inline:.125rem}
  table[aria-labelledby="publications"] thead{font-size:.75rem}
}
</style></head><body><main><h1>${heading}</h1>${content}</main></body></html>`;
}
