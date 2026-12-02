import type { Feature, FeatureCollection } from 'geojson';
import type { GeoJSONSource, Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import type { WebMapPublication } from './web-map-contract.js';

type Read = <T>(path: string, signal?: AbortSignal) => Promise<T>;
type ReadResponse = (path: string, signal: AbortSignal) => Promise<Response>;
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
  features(bounds: Bounds, signal: AbortSignal): AsyncIterable<Feature[]>;
  details(feature: Feature, signal: AbortSignal): Promise<unknown>;
};

type FeaturePage = FeatureCollection & { links?: { rel: string; href: string }[] };

async function featuresReader(root: string, read: Read): Promise<VectorReader> {
  const items = new URL(root + '/items');
  await read(root + '?f=json');
  return {
    async *features(bounds, signal) {
      const firstPage = new URL(items);
      firstPage.search = new URLSearchParams({ f: 'json', bbox: bounds.join(',') }).toString();
      const visited = new Set<string>();
      let next: URL | undefined = firstPage;
      while (next) {
        signal.throwIfAborted();
        if (visited.has(next.href)) throw new Error('Ссылка на страницу Features повторяется.');
        visited.add(next.href);
        const page: FeaturePage = await read(next.href, signal);
        yield page.features;
        const link: string | undefined = page.links?.find(({ rel }) => rel === 'next')?.href;
        const address: URL | undefined = link ? new URL(link, next) : undefined;
        if (address && (address.origin !== items.origin || address.pathname !== items.pathname)) {
          throw new Error('Ссылка на страницу Features ведёт за пределы коллекции.');
        }
        next = address;
      }
    },
    async details(feature, signal) {
      if (feature.id === undefined) return feature.properties;
      const item = await read<Feature>(items.href + '/' + encodeURIComponent(feature.id) + '?f=json', signal);
      return item.properties;
    },
  };
}

function splitBounds([west, south, east, north]: Bounds): [Bounds, Bounds] {
  if (east - west >= north - south) {
    const middle = (west + east) / 2;
    if (middle > west && middle < east) return [[west, south, middle, north], [middle, south, east, north]];
  } else {
    const middle = (south + north) / 2;
    if (middle > south && middle < north) return [[west, south, east, middle], [west, middle, east, north]];
  }
  throw new Error('Не удалось разделить область DGGS.');
}

async function dggsReader(root: string, read: Read, readResponse: ReadResponse): Promise<VectorReader> {
  const systems = root + '/dggs';
  const system = systems + '/h3';
  const zones = system + '/zones';
  const { extent } = await read<{ extent?: { spatial?: { bbox?: Bounds[] } } }>(root);
  const coverage = extent?.spatial?.bbox?.[0];
  const list = await read<{ dggrs: { id: string }[] }>(systems);
  const { maxRefinementLevel: resolution } = await read<{ maxRefinementLevel: number }>(system);
  if (!list.dggrs.some(({ id }) => id === 'h3') || !Number.isInteger(resolution) || resolution < 0 || resolution > 15) {
    throw new Error('В описании публикации отсутствует поддерживаемая система DGGS.');
  }
  const limit = 1000;
  // A finer H3 level has about seven times as many cells in the same area.
  // Bound the initial window before the provider enumerates candidates.
  const maxSpan = Math.min(90, 1800 / 7 ** (resolution / 2));
  return {
    async *features(bounds, signal) {
      const [west, south, east, north] = bounds;
      const window: Bounds = coverage?.length === 4 && coverage.every(Number.isFinite)
        ? [Math.max(west, coverage[0]), Math.max(south, coverage[1]),
          Math.min(east, coverage[2]), Math.min(north, coverage[3])]
        : bounds;
      if (window[0] >= window[2] || window[1] >= window[3]) return;
      const pending = [window];
      while (pending.length) {
        signal.throwIfAborted();
        const window = pending.pop()!;
        const [west, south, east, north] = window;
        if (Math.max(east - west, north - south) > maxSpan) {
          pending.push(...splitBounds(window));
          continue;
        }
        const query = new URLSearchParams({ bbox: window.join(','), 'zone-level': String(resolution),
          'compact-zones': 'false', limit: String(limit) });
        // Native JSON limits the matched IDs. GeoJSON limits the candidates before matching them.
        const response = await readResponse(zones + '?' + query, signal);
        if (response.status === 204) continue;
        const { zones: ids }: { zones: string[] } = await response.json();
        if (!ids.length) continue;
        if (ids.length < limit) {
          query.set('f', 'geojson');
          query.set('geometry', 'zone-region');
          const result = await read<FeatureCollection>(zones + '?' + query, signal);
          const features = result.features.map((feature) => ({ ...feature, id: feature.properties?.zoneId }));
          const actualIds = new Set(features.map(({ id }) => id));
          if (ids.every((id) => actualIds.has(id))) {
            yield features;
            continue;
          }
        }
        pending.push(...splitBounds(window));
      }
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

export async function makeVectorReader(publication: WebMapPublication, read: Read, readResponse: ReadResponse) {
  const root = publication.url.replace(/\/$/, '');
  return publication.protocol === 'features' ? featuresReader(root, read) : dggsReader(root, read, readResponse);
}

export function drawVector(map: MapLibreMap, reader: VectorReader, detail: HTMLElement,
  loading: () => void, completed: () => void, failed: (error: unknown, partial?: boolean) => void) {
  let pending: AbortController | undefined;
  let selected: AbortController | undefined;
  const visibleFeatures = new Map<number, Feature>();
  let renderId = 0;
  const clearDetail = () => {
    selected?.abort();
    detail.hidden = true;
    detail.replaceChildren();
  };
  async function redraw() {
    pending?.abort();
    clearDetail();
    const { signal } = pending = new AbortController();
    loading();
    visibleFeatures.clear();
    const seen = new Set<Feature['id']>();
    try {
      const source = map.getSource<GeoJSONSource>('publication')!;
      await source.setData({ type: 'FeatureCollection', features: [] });
      for (const bounds of windows(map)) {
        for await (const batch of reader.features(bounds, signal)) {
          if (signal.aborted) return;
          const add: Feature[] = [];
          for (const feature of batch) {
            if (feature.id !== undefined) {
              if (seen.has(feature.id)) continue;
              seen.add(feature.id);
            }
            // Stale rendered tiles must not resolve to features from a new view.
            const id = ++renderId;
            visibleFeatures.set(id, feature);
            add.push({ ...feature, id });
          }
          if (add.length) await source.updateData({ add });
        }
      }
      if (!signal.aborted) completed();
    } catch (error) {
      if (!signal.aborted) failed(error, visibleFeatures.size > 0);
    }
  }
  map.once('load', () => {
    void redraw();
    map.on('moveend', () => { void redraw(); });
  });
  map.on('remove', () => { pending?.abort(); clearDetail(); });
  map.on('click', async ({ point }) => {
    clearDetail();
    const id = map.queryRenderedFeatures(point, { layers: vectorLayers })[0]?.id;
    const feature = typeof id === 'number' ? visibleFeatures.get(id) : undefined;
    if (!feature) return;
    const { signal } = selected = new AbortController();
    try {
      const value = await reader.details(feature, signal);
      if (signal.aborted || value === undefined) return;
      const content = document.createElement('pre');
      content.textContent = JSON.stringify(value, null, 2);
      detail.replaceChildren(content);
      detail.hidden = false;
    } catch (error) {
      if (!signal.aborted) failed(error);
    }
  });
}
