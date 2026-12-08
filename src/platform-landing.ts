import { builtInProviderId, builtInProviderRoot, configuredProviders, protocolOpenApiUrl, providerRouteOwner, providerRoutes, publicationEntries, publicationRoot, publicationUrl,
  type FeaturesConfig, type Publication } from './config.js';
import { publicationAccess, type PublicationReader } from './publication-access.js';
import { mcpUrl } from './mcp-config.js';

interface ProtocolPage {
  protocol: Publication['protocol'];
  url?: string;
  openApiUrl?: string | null;
  secondary?: boolean;
}

export interface Landing {
  origin: string;
  accounts: boolean;
  registrationEnabled?: boolean;
  mcpUrl?: string | null;
  providers: { id: string; url?: string; pages: ProtocolPage[] }[];
  publications: { id: string; title: string; url: string; access: Publication['access']; openApiUrl?: string | null }[];
}

export function escapeHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function landingFor(config: FeaturesConfig): Landing {
  const entries = publicationEntries(config);
  const builtIn = builtInProviderId(config);
  const builtInRoot = builtInProviderRoot(config);
  const ids = Object.keys(configuredProviders(config));
  const providers: Landing['providers'] = ids.map((id) => ({ id, pages: [],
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
    publications: entries.map(([id, publication]) => ({ id, title: publication.title, access: publication.access,
      url: publicationUrl(config, id, publication), openApiUrl: openApiUrls.get(publicationRoot(config, publication)) })) };
}

export const landingPolicy = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

const link = (url: string, label: string) => `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`;
const label = (name: string, url?: string) => url ? link(url, name) : escapeHtml(name);
const catalogRow = (title: string, openApiUrl?: string | null, kind?: 'provider' | 'protocol') =>
  `<tr${kind ? ` class="${kind}"` : ''}><th scope="row">${title}</th><td>${openApiUrl ? link(openApiUrl, 'OpenAPI') : ''}</td></tr>`;
const catalogTable = (headingId: string, rows: string[], empty: string) => rows.length
  ? `<table aria-labelledby="${headingId}"><colgroup><col><col class="openapi-column"></colgroup>
<thead><tr><th scope="col">Название</th><th scope="col">OpenAPI</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
  : `<p>${empty}</p>`;

export function landingPage(landing: Landing, reader: PublicationReader | null = null, showMcp = false, signedIn = false) {
  let accounts = '';
  if (landing.accounts) {
    const accountLink = (path: string, title: string) => link(new URL(path, landing.origin).href, title);
    const accountLinks = signedIn ? [accountLink('/account/profile', 'Профиль')] : [
      ...(landing.registrationEnabled === false ? [] : [accountLink('/account/register', 'Регистрация')]),
      accountLink('/account/login?return=%2F', 'Вход'),
    ];
    accounts = `<nav aria-label="Учётная запись">${accountLinks.join('\n')}</nav>`;
  }
  const providers = landing.providers.flatMap(({ id, url, pages }) => {
    const [firstPage] = pages;
    const singlePage = pages.length === 1 && firstPage && firstPage.protocol !== 'mvt' && !firstPage.secondary
      ? firstPage.url : undefined;
    const schemas = [...new Set(pages.flatMap(({ openApiUrl }) => openApiUrl ? [openApiUrl] : []))];
    return [catalogRow(label(id, url ?? singlePage), schemas.length === 1 ? schemas[0] : null, 'provider'),
      ...pages.map(({ protocol, url, openApiUrl }) => catalogRow(label(protocol, url), openApiUrl, 'protocol'))];
  });
  const publications = landing.publications.flatMap(({ id, title, url, access, openApiUrl }) =>
    publicationAccess(access, id, reader) === 200 ? [catalogRow(link(url, title), openApiUrl)] : []);
  const mcp = showMcp && landing.mcpUrl ? `<p>${link(landing.mcpUrl, 'MCP')}</p>` : '';
  return page('GIS Platform', `${accounts}${mcp}<section><h2 id="providers">Сервис-провайдеры</h2>
${catalogTable('providers', providers, 'Экземпляров пока нет.')}</section>
<section><h2 id="publications">Публикации</h2>${catalogTable('publications', publications, 'Доступных публикаций пока нет.')}</section>`);
}

function page(title: string, content: string) {
  const heading = escapeHtml(title);
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading}</title><style>
body{margin:0;background:#f4f6f5;color:#172822;font:1rem/1.5 system-ui,sans-serif}
main{max-width:44rem;margin:3rem auto;padding:0 1.25rem} h1{line-height:1.15} h2{margin-top:2rem}
nav{display:flex;gap:1rem;flex-wrap:wrap} a{color:#215e4e}
table{width:100%;table-layout:fixed;border-collapse:collapse}
.openapi-column{width:6rem} th,td{padding:.45rem .5rem;border-bottom:1px solid #d5dfda;vertical-align:top}
th{text-align:left;overflow-wrap:anywhere} tr>:last-child{text-align:right}
tbody th{font-weight:400} tr.provider th{font-weight:600} tr.protocol th{padding-inline-start:1.5rem}
</style></head><body><main><h1>${heading}</h1>${content}</main></body></html>`;
}
