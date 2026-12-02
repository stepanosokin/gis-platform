import type { LayerSpecification, LngLatLike, Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import { supportsWebMap, webMapConsentPath, webMapDescriptorPath, webMapDeviceGrant, webMapDevicePath,
  webMapRefreshGrant, webMapTokenPath, type WebMapDescription, type WebMapPublication } from './web-map-contract.js';
import { drawVector, makeVectorReader, vectorStyle } from './web-map-vector.js';
import { drawMapImage, readMapImage, readOgcTiles, type TileJson } from './web-map-imagery.js';

const gateway = new URL(import.meta.url).origin;
const status = document.querySelector<HTMLElement>('#gis-map-status')!;
const publicationSelect = document.querySelector<HTMLSelectElement>('#gis-map-publication')!;

function readHeaders(token?: string) {
  return token ? { Authorization: 'Bearer ' + token } : undefined;
}

class ReadError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}

async function readResource(url: string, token?: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(url, { headers: readHeaders(token), credentials: 'omit', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) throw new ReadError(response.status);
  return response;
}

async function readJson<T>(url: string, token?: string, signal?: AbortSignal): Promise<T> {
  return (await readResource(url, token, signal)).json();
}

function publicationResource(url: string, publication: WebMapPublication) {
  const root = new URL(publication.url);
  const address = new URL(url, root);
  if (address.origin !== gateway || (address.pathname !== root.pathname && !address.pathname.startsWith(root.pathname + '/'))) {
    throw new Error('В описании слоя указан ресурс за пределами публикации.');
  }
  return address.href;
}

async function styleFor(publication: WebMapPublication, read: <T>(url: string) => Promise<T>): Promise<string | StyleSpecification> {
  if (publication.style_url) return publicationResource(publication.style_url, publication);
  const tileJson = publication.protocol === 'tiles'
    ? await readOgcTiles(publication.url, read, readJson)
    : await read<TileJson>(publication.url);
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
  refresh_token: string;
  publication_ids: string[];
  expires_in: number;
  grant_expires_in: number;
};

type ActiveAccess = {
  token: string;
  refreshToken: string;
  grantUntil: number;
  refreshAt: number;
  nonce?: string;
  timer?: ReturnType<typeof setTimeout>;
  pending?: boolean;
  restoreView?: number;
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
  const detail = document.querySelector<HTMLElement>('#gis-map-detail') ?? document.createElement('aside');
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
  let access: ActiveAccess | undefined;
  let control: ReturnType<typeof accessControls> | undefined;
  let map: MapLibreMap | undefined;
  let center: LngLatLike = manifest.center;
  let zoom = manifest.zoom;
  let view = 0;
  const hiddenIds = () => manifest.publication_ids.filter((id) => !publications.some((item) => item.id === id));
  function updateSelection() {
    const selected = publicationSelect.value;
    publicationSelect.replaceChildren(...publications.map(({ id, title }) => new Option(title, id)));
    if (publications.some(({ id }) => id === selected)) publicationSelect.value = selected;
    publicationSelect.hidden = publications.length < 2;
  }
  function showUnavailable() {
    if (!control) return;
    const unavailable = hiddenIds();
    control.showUnavailable(unavailable);
    control.panel.hidden = Boolean(access && !unavailable.length);
  }
  function endAccess(active: ActiveAccess) {
    if (access !== active) return;
    clearTimeout(active.timer);
    access = undefined;
    const showingPublic = publicPublications.some(({ id }) => id === publicationSelect.value);
    publications = publicPublications;
    updateSelection();
    if (control) {
      control.button.hidden = false;
      control.report('Доступ закончился. Подтвердите чтение снова.');
      showUnavailable();
    }
    if (!showingPublic) void display();
  }
  function scheduleRefresh(active: ActiveAccess, delay = active.refreshAt - Date.now()) {
    clearTimeout(active.timer);
    active.timer = setTimeout(() => { void refresh(active); }, Math.max(0, delay));
  }
  function acceptTokens(active: ActiveAccess, result: AccessResult) {
    const now = Date.now();
    active.token = result.access_token;
    active.refreshToken = result.refresh_token;
    active.nonce = undefined;
    active.grantUntil = Math.min(active.grantUntil, now + result.grant_expires_in * 1000);
    const lifetime = result.expires_in * 1000;
    const expiresAt = now + lifetime;
    active.refreshAt = expiresAt >= active.grantUntil - 1000 ? active.grantUntil :
      expiresAt - Math.min(30_000, lifetime / 2);
    scheduleRefresh(active);
  }
  async function refresh(active: ActiveAccess) {
    if (active !== access) return;
    if (Date.now() >= active.grantUntil) return endAccess(active);
    if (active.pending) return;
    active.pending = true;
    try {
      const response = await submit(webMapTokenPath, { grant_type: webMapRefreshGrant,
        refresh_token: active.refreshToken, refresh_nonce: active.nonce ??= crypto.randomUUID() });
      if (active !== access) return;
      if (response.status === 400 && (await response.json()).error === 'invalid_grant') return endAccess(active);
      if (!response.ok) throw new Error('Не удалось продлить доступ.');
      const result = await response.json() as AccessResult;
      if (active !== access) return;
      acceptTokens(active, result);
      const redraw = active.restoreView === view;
      active.restoreView = undefined;
      if (redraw) void display(false);
    } catch {
      if (active === access) scheduleRefresh(active, Math.min(5000, active.grantUntil - Date.now()));
    } finally {
      active.pending = false;
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && access && Date.now() >= access.refreshAt) void refresh(access);
  });
  function handleReadError(publication: WebMapPublication, currentView: number, error: unknown,
    recover: boolean, partial = false) {
    if (view !== currentView) return;
    const status = error instanceof ReadError || error instanceof maplibre.AJAXError ? error.status : undefined;
    if (access && !publicPublications.includes(publication)) {
      if (status === 401 && recover) {
        access.restoreView = currentView;
        void refresh(access);
        return;
      }
      if (status === 401 || status === 403) {
        publications = publications.filter((item) => item !== publication);
        updateSelection();
        showUnavailable();
        void display();
        return;
      }
    }
    showStatus(partial ? 'Слой загружен не полностью.' : 'Не удалось загрузить ресурсы публикации.');
  }
  async function display(recover = true) {
    const currentView = ++view;
    detail.hidden = true;
    if (map) {
      center = map.getCenter();
      zoom = map.getZoom();
      map.remove();
      map = undefined;
    }
    const publication = publications[publicationSelect.selectedIndex];
    if (!publication) {
      showStatus('Публикации карты недоступны.');
      return;
    }
    const anonymous = publicPublications.includes(publication);
    const token = () => anonymous ? undefined : access?.token;
    showStatus('Загрузка карты…');
    try {
      const read = <T>(path: string, signal?: AbortSignal) => readJson<T>(publicationResource(path, publication),
        token(), signal);
      const reader = publication.protocol === 'features' || publication.protocol === 'dggs'
        ? await makeVectorReader(publication, read, (path, signal) =>
          readResource(publicationResource(path, publication), token(), signal)) : undefined;
      const mapImage = publication.protocol === 'maps' && publication.bbox &&
        await readMapImage(publication.url, publication.bbox, read, async (path) =>
          (await readResource(publicationResource(path, publication), token())).blob());
      const style: string | StyleSpecification = reader ? vectorStyle() :
        mapImage ? { version: 8, sources: {}, layers: [] } : await styleFor(publication, read);
      if (currentView !== view) return;
      const current = new maplibre.Map({ container: 'gis-map', style, center, zoom,
        // The gateway is cross-origin for file:// so same-origin credentials omit cookies.
        transformRequest: (url) => ({ url: publicationResource(url, publication), credentials: 'same-origin',
          headers: readHeaders(token()) }),
      });
      map = current;
      let failed = false;
      const completed = () => {
        if (currentView === view) {
          recover = true;
          if (reader || !failed) status.hidden = true;
        }
      };
      const fail = (error: unknown, partial = false) => {
        failed = true;
        handleReadError(publication, currentView, error, recover, partial);
      };
      current.on('error', ({ error }) => fail(error));
      if (mapImage) current.once('load', () => drawMapImage(current, mapImage));
      if (reader) drawVector(current, reader, detail, () => showStatus('Загрузка объектов…'), completed, fail);
      else current.once('idle', completed);
    } catch (error) {
      handleReadError(publication, currentView, error, recover);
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
  const missing = hiddenIds();
  if (missing.length) {
    const controls = control = accessControls();
    controls.button.addEventListener('click', () => {
      const popup = window.open('about:blank', '_blank');
      if (popup) popup.opener = null;
      controls.button.disabled = true;
      void requestAccess(missing, controls, popup).then(async (result) => {
        if (!result) return;
        const active: ActiveAccess = { token: '', refreshToken: '', grantUntil: Infinity, refreshAt: 0 };
        access = active;
        acceptTokens(active, result);
        const descriptors = await Promise.all(result.publication_ids.map((id) => loadPublication(id, result.access_token)));
        if (access !== active) return;
        const protectedPublications = descriptors.filter((publication) => publication !== undefined);
        const alreadyVisible = publicPublications.some(({ id }) => id === publicationSelect.value);
        publications = [...publicPublications, ...protectedPublications];
        updateSelection();
        controls.report('');
        controls.button.hidden = true;
        showUnavailable();
        if (!alreadyVisible) await display();
      }).catch(() => controls.report('Не удалось получить доступ. Попробуйте снова.')).finally(() => {
        controls.button.disabled = false;
      });
    });
  }
}

void openMap().catch(() => showStatus('Не удалось открыть карту GIS Platform.'));
