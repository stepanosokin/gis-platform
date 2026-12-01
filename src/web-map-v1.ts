import type { LayerSpecification, Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import type { WebMapDescription, WebMapPublication } from './web-map-contract.js';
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

async function readJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { credentials: 'omit', redirect: 'error' });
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

async function styleFor(publication: WebMapPublication): Promise<string | StyleSpecification> {
  if (publication.style_url) return publicationResource(publication.style_url, publication);
  const tileJson = await readJson<TileJson>(publicationResource(publication.url, publication));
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

async function openMap() {
  const manifest: WebMapDescription = JSON.parse(document.querySelector('#gis-web-map')!.textContent!);
  if (manifest.version !== 1 || manifest.gateway !== gateway || !Array.isArray(manifest.publication_ids)) {
    throw new Error('Неподдерживаемое описание карты.');
  }
  const moduleUrl = new URL('maplibre-gl.mjs', import.meta.url).href;
  const maplibre: typeof import('maplibre-gl') = await import(moduleUrl);
  const available = await Promise.allSettled(manifest.publication_ids.map((id) =>
    readJson<WebMapPublication>(new URL('publications/' + encodeURIComponent(id), import.meta.url).href)));
  const publications = available.flatMap((result) =>
    result.status === 'fulfilled' && result.value.protocol === 'mvt' ? [result.value] : []);
  if (!publications.length) {
    showStatus('Публикации карты недоступны.');
    return;
  }
  publicationSelect.replaceChildren(...publications.map(({ id, title }) => new Option(title, id)));
  publicationSelect.hidden = publications.length < 2;
  let map: MapLibreMap | undefined;
  let view = 0;
  async function display() {
    const currentView = ++view;
    const publication = publications[publicationSelect.selectedIndex]!;
    showStatus('Загрузка карты…');
    try {
      const style = await styleFor(publication);
      if (currentView !== view) return;
      const center = map?.getCenter() ?? manifest.center;
      const zoom = map?.getZoom() ?? manifest.zoom;
      map?.remove();
      const current = new maplibre.Map({ container: 'gis-map', style, center, zoom,
        // The gateway is cross-origin for file:// so same-origin credentials omit cookies.
        transformRequest: (url) => ({ url: publicationResource(url, publication), credentials: 'same-origin' }),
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
  await display();
}

void openMap().catch(() => showStatus('Не удалось открыть карту GIS Platform.'));
