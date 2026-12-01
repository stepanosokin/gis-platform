import type { Feature, FeatureCollection } from 'geojson';
import type { GeoJSONSource, Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import type { WebMapPublication } from './web-map-contract.js';

type Read = <T>(path: string, signal?: AbortSignal) => Promise<T>;
type Bounds = [number, number, number, number];

const vectorLayers = ['area', 'edge', 'point'];

export function vectorStyle(): StyleSpecification {
  return {
    version: 8,
    sources: { publication: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } },
    layers: [
      { id: 'area', type: 'fill', source: 'publication', filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': '#187a80', 'fill-opacity': 0.45 } },
      { id: 'edge', type: 'line', source: 'publication', filter: ['!=', ['geometry-type'], 'Point'],
        paint: { 'line-color': '#187a80', 'line-width': 2 } },
      { id: 'point', type: 'circle', source: 'publication', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-color': '#187a80', 'circle-radius': 5 } },
    ],
  };
}

function windows(map: MapLibreMap): Bounds[] {
  const view = map.getBounds();
  const width = view.getEast() - view.getWest();
  const south = Math.max(-90, view.getSouth());
  const north = Math.min(90, view.getNorth());
  if (width >= 360) return [[-180, south, 180, north]];
  const west = (((view.getWest() + 180) % 360 + 360) % 360) - 180;
  const east = west + width;
  return east > 180 ? [[west, south, 180, north], [-180, south, east - 360, north]] :
    [[west, south, east, north]];
}

type VectorReader = {
  features(bounds: Bounds, signal: AbortSignal): Promise<Feature[]>;
  details(feature: Feature, signal: AbortSignal): Promise<unknown>;
};

type FeaturePage = FeatureCollection & { links?: { rel: string; href: string }[] };

async function featuresReader(root: string, read: Read): Promise<VectorReader> {
  const items = new URL(root + '/items');
  await read(root + '?f=json');
  return {
    async features(bounds, signal) {
      const firstPage = new URL(items);
      firstPage.search = new URLSearchParams({ f: 'json', bbox: bounds.join(',') }).toString();
      const features: Feature[] = [];
      const visited = new Set<string>();
      let next: URL | undefined = firstPage;
      while (next && visited.size < 10 && features.length < 1000 && !visited.has(next.href)) {
        visited.add(next.href);
        const page: FeaturePage = await read(next.href, signal);
        features.push(...page.features.slice(0, 1000 - features.length));
        const link: string | undefined = page.links?.find(({ rel }) => rel === 'next')?.href;
        const address: URL | undefined = link ? new URL(link, next) : undefined;
        next = address?.origin === items.origin && address.pathname === items.pathname ? address : undefined;
      }
      return features;
    },
    async details(feature, signal) {
      if (feature.id === undefined) return feature.properties;
      const item = await read<Feature>(items.href + '/' + encodeURIComponent(feature.id) + '?f=json', signal);
      return item.properties;
    },
  };
}

async function dggsReader(root: string, read: Read): Promise<VectorReader> {
  const systems = root + '/dggs';
  const system = systems + '/h3';
  const zones = system + '/zones';
  await read(root);
  const list = await read<{ dggrs: { id: string }[] }>(systems);
  const { maxRefinementLevel: resolution } = await read<{ maxRefinementLevel: number }>(system);
  if (!list.dggrs.some(({ id }) => id === 'h3') || !Number.isInteger(resolution) || resolution < 0 || resolution > 15) {
    throw new Error('В описании публикации отсутствует поддерживаемая система DGGS.');
  }
  return {
    async features(bounds, signal) {
      const query = new URLSearchParams({ bbox: bounds.join(','), 'zone-level': String(resolution),
        'compact-zones': 'false', geometry: 'zone-region', f: 'geojson' });
      const { features } = await read<FeatureCollection>(zones + '?' + query, signal);
      return features.map((feature) => ({ ...feature, id: feature.properties?.zoneId }));
    },
    async details(feature, signal) {
      const id = feature.id;
      if (typeof id !== 'string' || !/^[0-9a-f]{15}$/.test(id)) return;
      const zone = zones + '/' + id;
      const metadata = await read<{ id: string }>(zone, signal);
      if (metadata.id !== id) throw new Error('Шлюз вернул описание другой зоны.');
      return read(zone + '/data?zone-depth=0', signal);
    },
  };
}

export async function makeVectorReader(publication: WebMapPublication, read: Read) {
  const root = publication.url.replace(/\/$/, '');
  return publication.protocol === 'features' ? featuresReader(root, read) : dggsReader(root, read);
}

export function drawVector(map: MapLibreMap, reader: VectorReader, detail: HTMLElement,
  completed: () => void, failed: (error: unknown) => void) {
  let pending: AbortController | undefined;
  let selected: AbortController | undefined;
  let visibleFeatures: Feature[] = [];
  const clearDetail = () => {
    selected?.abort();
    detail.hidden = true;
    detail.replaceChildren();
  };
  async function redraw() {
    pending?.abort();
    clearDetail();
    const { signal } = pending = new AbortController();
    try {
      const pages = await Promise.all(windows(map).map((bounds) => reader.features(bounds, signal)));
      if (signal.aborted) return;
      const seen = new Set<Feature['id']>();
      const features = pages.flat().filter(({ id }) => {
        if (id === undefined) return true;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      // MapLibre serializes GeoJSON IDs into its vector tiles. Render numeric indexes and retain the original IDs.
      visibleFeatures = [];
      map.getSource<GeoJSONSource>('publication')!.setData({
        type: 'FeatureCollection', features: features.map((feature, index) => ({ ...feature, id: index + 1 })),
      });
      map.once('idle', () => {
        if (signal.aborted) return;
        visibleFeatures = features;
        completed();
      });
    } catch (error) {
      if (!signal.aborted) failed(error);
    }
  }
  map.once('load', () => {
    void redraw();
    map.on('moveend', () => { void redraw(); });
  });
  map.on('remove', () => { pending?.abort(); clearDetail(); });
  map.on('click', async ({ point }) => {
    clearDetail();
    const index = map.queryRenderedFeatures(point, { layers: vectorLayers })[0]?.id;
    const feature = typeof index === 'number' ? visibleFeatures[index - 1] : undefined;
    if (!feature) return;
    const { signal } = selected = new AbortController();
    try {
      const value = await reader.details(feature, signal);
      if (signal.aborted || value === undefined) return;
      const content = document.createElement('pre');
      content.textContent = JSON.stringify(value, null, 2);
      detail.replaceChildren(content);
      detail.hidden = false;
      completed();
    } catch (error) {
      if (!signal.aborted) failed(error);
    }
  });
}
