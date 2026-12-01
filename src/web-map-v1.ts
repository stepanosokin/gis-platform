import type { LayerSpecification, Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import { supportsWebMap, webMapConsentPath, webMapDescriptorPath, webMapDeviceGrant, webMapDevicePath,
  webMapTokenPath, type WebMapDescription, type WebMapPublication } from './web-map-contract.js';
type TileJson = {
  tiles: string[];
  vector_layers?: { id: string }[];
  attribution?: string;
  minzoom?: number;
  maxzoom?: number;
};

const gateway = new URL(import.meta.url).origin;
const status = document.querySelector<HTMLElement>('#gis-map-status')!;
const publicationSelect = document.querySelector<HTMLSelectElement>('#gis-map-publication')!;

function readHeaders(token?: string) {
  return token ? { Authorization: 'Bearer ' + token } : undefined;
}

async function readJson<T>(url: string, token?: string): Promise<T> {
  const response = await fetch(url, { headers: readHeaders(token), credentials: 'omit', redirect: 'error',
    signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function publicationResource(url: string, publication: WebMapPublication) {
  const root = new URL(publication.url);
  const address = new URL(url, root);
  if (address.origin !== gateway || (address.pathname !== root.pathname && !address.pathname.startsWith(root.pathname + '/'))) {
    throw new Error('В описании слоя указан ресурс за пределами публикации.');
  }
  return address.href;
}

async function styleFor(publication: WebMapPublication, token?: string): Promise<string | StyleSpecification> {
  if (publication.style_url) return publicationResource(publication.style_url, publication);
  const tileJson = await readJson<TileJson>(publicationResource(publication.url, publication), token);
  const { attribution, minzoom, maxzoom, tiles, vector_layers } = tileJson;
  // MapLibre applies explicit source options over its defaults, including undefined values.
  const source = { tiles, ...(typeof attribution === 'string' && { attribution }),
    ...(Number.isFinite(minzoom) && { minzoom }), ...(Number.isFinite(maxzoom) && { maxzoom }) };
  if (!vector_layers?.length) {
    return { version: 8, sources: { publication: { type: 'raster', ...source, tileSize: 256 } },
      layers: [{ id: 'raster', type: 'raster', source: 'publication' }] };
  }
  const layers = vector_layers.flatMap<LayerSpecification>(({ id }, index) => {
    const shared = { source: 'publication', 'source-layer': id };
    return [
      { ...shared, id: `polygon-${index}`, type: 'fill', filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': '#187a80', 'fill-opacity': 0.45 } },
      { ...shared, id: `line-${index}`, type: 'line', filter: ['==', ['geometry-type'], 'LineString'],
        paint: { 'line-color': '#187a80', 'line-width': 2 } },
      { ...shared, id: `point-${index}`, type: 'circle', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-color': '#187a80', 'circle-radius': 5 } },
    ];
  });
  return { version: 8, sources: { publication: { type: 'vector', ...source } }, layers };
}

function showStatus(message: string) {
  status.hidden = false;
  status.textContent = message;
}

type DeviceRequest = {
  device_code: string;
  user_code: string;
  verification_uri_complete: string;
  interval: number;
  expires_in: number;
};
type AccessResult = {
  access_token: string;
  publication_ids: string[];
  expires_in: number;
};

async function submit(path: string, fields: Record<string, string>) {
  return fetch(new URL(path, gateway), {
    method: 'POST', credentials: 'omit', redirect: 'error', body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(10_000),
  });
}

function accessControls() {
  const panel = document.createElement('section');
  panel.id = 'gis-map-access';
  panel.setAttribute('aria-label', 'Доступ к публикациям');
  panel.style.cssText = 'position:absolute;z-index:1;left:1rem;top:4rem;padding:.5rem;background:white;' +
    'color:#1b282d;font:1rem system-ui;max-width:min(27rem,calc(100vw - 3rem))';
  const button = document.createElement('button');
  button.id = 'gis-access-request';
  button.type = 'button';
  button.textContent = 'Получить доступ';
  const message = document.createElement('p');
  message.id = 'gis-access-status';
  message.setAttribute('role', 'status');
  message.hidden = true;
  const code = document.createElement('strong');
  code.id = 'gis-access-code';
  const unavailable = document.createElement('ul');
  unavailable.id = 'gis-access-unavailable';
  unavailable.setAttribute('aria-label', 'Недоступные публикации');
  unavailable.hidden = true;
  const link = document.createElement('a');
  link.id = 'gis-access-link';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'Открыть GIS Platform';
  link.hidden = true;
  panel.append(button, message, link, unavailable);
  publicationSelect.after(panel);
  const report = (text: string) => {
    message.hidden = !text;
    message.textContent = text;
  };
  const showUnavailable = (ids: string[]) => {
    unavailable.replaceChildren(...ids.map((id) => {
      const item = document.createElement('li');
      item.textContent = 'Публикация ' + id + ' недоступна.';
      return item;
    }));
    unavailable.hidden = ids.length === 0;
  };
  return { panel, button, message, code, link, report, showUnavailable };
}

async function requestAccess(ids: string[], control: ReturnType<typeof accessControls>, popup: Window | null) {
  const { code, link, message, report } = control;
  report('Запрашиваем доступ…');
  let opened = false;
  try {
    const response = await submit(webMapDevicePath, { publication_ids: ids.join(',') });
    if (!response.ok) throw new Error('Не удалось запросить доступ.');
    const device = await response.json() as DeviceRequest;
    const uri = new URL(device.verification_uri_complete);
    if (uri.origin !== gateway || uri.pathname !== webMapConsentPath) throw new Error();
    code.textContent = device.user_code;
    report('Сверьте код ');
    message.append(code, ' на сайте GIS Platform.');
    link.href = uri.href;
    link.hidden = false;
    if (popup && !popup.closed) {
      popup.location.replace(uri.href);
      opened = true;
    }

    let interval = device.interval;
    const deadline = Date.now() + device.expires_in * 1000;
    while (Date.now() + interval * 1000 < deadline) {
      await new Promise((resolve) => setTimeout(resolve, interval * 1000));
      let polled: Response;
      try {
        polled = await submit(webMapTokenPath, { grant_type: webMapDeviceGrant,
          device_code: device.device_code });
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'TimeoutError') throw error;
        interval *= 2;
        continue;
      }
      if (polled.ok) return await polled.json() as AccessResult;
      const { error } = await polled.json();
      if (error === 'authorization_pending') continue;
      if (error === 'slow_down') { interval += 5; continue; }
      if (error === 'access_denied') { report('Доступ не предоставлен.'); return; }
      if (error === 'expired_token') break;
      throw new Error('Не удалось получить доступ.');
    }
    report('Время подтверждения истекло. Запросите доступ снова.');
  } finally {
    link.hidden = true;
    link.removeAttribute('href');
    if (!opened) popup?.close();
  }
}

async function openMap() {
  const manifest: WebMapDescription = JSON.parse(document.querySelector('#gis-web-map')!.textContent!);
  if (manifest.version !== 1 || manifest.gateway !== gateway || !Array.isArray(manifest.publication_ids)) {
    throw new Error('Неподдерживаемое описание карты.');
  }
  const moduleUrl = new URL('maplibre-gl.mjs', import.meta.url).href;
  const maplibre: typeof import('maplibre-gl') = await import(moduleUrl);
  async function loadPublication(id: string, token?: string) {
    try {
      const publication = await readJson<WebMapPublication>(
        new URL(webMapDescriptorPath + '/' + encodeURIComponent(id), gateway).href, token);
      if (supportsWebMap(publication.protocol)) return publication;
    } catch {
      // Protected, removed and temporarily unavailable descriptions all stay out of the layer list.
    }
  }
  const publicPublications: WebMapPublication[] = [];
  let publications = publicPublications;
  let accessToken: string | undefined;
  let map: MapLibreMap | undefined;
  let view = 0;
  function updateSelection() {
    const selected = publicationSelect.value;
    publicationSelect.replaceChildren(...publications.map(({ id, title }) => new Option(title, id)));
    if (publications.some(({ id }) => id === selected)) publicationSelect.value = selected;
    publicationSelect.hidden = publications.length < 2;
  }
  async function display() {
    const currentView = ++view;
    const publication = publications[publicationSelect.selectedIndex];
    if (!publication) {
      map?.remove();
      map = undefined;
      showStatus('Публикации карты недоступны.');
      return;
    }
    const token = publicPublications.includes(publication) ? undefined : accessToken;
    showStatus('Загрузка карты…');
    try {
      const style = await styleFor(publication, token);
      if (currentView !== view) return;
      const center = map?.getCenter() ?? manifest.center;
      const zoom = map?.getZoom() ?? manifest.zoom;
      map?.remove();
      const current = new maplibre.Map({ container: 'gis-map', style, center, zoom,
        // The gateway is cross-origin for file:// so same-origin credentials omit cookies.
        transformRequest: (url) => ({ url: publicationResource(url, publication), credentials: 'same-origin',
          headers: readHeaders(token) }),
      });
      map = current;
      let failed = false;
      current.on('error', () => {
        failed = true;
        if (currentView === view) showStatus('Не удалось загрузить ресурсы публикации.');
      });
      current.once('idle', () => {
        if (currentView === view && !failed) status.hidden = true;
      });
    } catch {
      if (currentView === view) showStatus('Не удалось загрузить ресурсы публикации.');
    }
  }
  publicationSelect.addEventListener('change', () => { void display(); });
  const position = (id: string) => manifest.publication_ids.indexOf(id) + 1;
  await Promise.all(manifest.publication_ids.map(async (id) => {
    const publication = await loadPublication(id);
    if (!publication) return;
    const first = !publicPublications.length;
    publicPublications.push(publication);
    publicPublications.sort((a, b) => position(a.id) - position(b.id));
    updateSelection();
    if (first) void display();
  }));
  if (!publications.length) await display();
  const missing = manifest.publication_ids.filter((id) => !publicPublications.some((publication) => publication.id === id));
  if (missing.length) {
    const control = accessControls();
    control.button.addEventListener('click', () => {
      const popup = window.open('about:blank', '_blank');
      if (popup) popup.opener = null;
      control.button.disabled = true;
      void requestAccess(missing, control, popup).then(async (access) => {
        if (!access) return;
        const token = accessToken = access.access_token;
        setTimeout(() => {
          accessToken = undefined;
          const showingPublic = publicPublications.some(({ id }) => id === publicationSelect.value);
          publications = publicPublications;
          updateSelection();
          control.button.hidden = false;
          control.panel.hidden = false;
          control.report('Срок доступа истёк.');
          control.showUnavailable(missing);
          if (!showingPublic) void display();
        }, access.expires_in * 1000);
        const descriptors = await Promise.all(access.publication_ids.map((id) => loadPublication(id, token)));
        if (accessToken !== token) return;
        const protectedPublications = descriptors.filter((publication) => publication !== undefined);
        const alreadyVisible = publicPublications.some(({ id }) => id === publicationSelect.value);
        publications = [...publicPublications, ...protectedPublications];
        updateSelection();
        const unavailable = missing.filter((id) => !protectedPublications.some((publication) => publication.id === id));
        control.report('');
        control.showUnavailable(unavailable);
        control.button.hidden = true;
        control.panel.hidden = !unavailable.length;
        if (!alreadyVisible) await display();
      }).catch(() => control.report('Не удалось получить доступ. Попробуйте снова.')).finally(() => {
        control.button.disabled = false;
      });
    });
  }
}

void openMap().catch(() => showStatus('Не удалось открыть карту GIS Platform.'));
