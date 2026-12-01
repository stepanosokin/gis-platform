import type { CanvasSourceSpecification, Map as MapLibreMap } from 'maplibre-gl';
import { isMatrixDefinition, matrixSet, matrixSetUri, tilesRelation, tilingSchemeRelation,
  xyzTileJsonTemplate } from './ogc-tiles-contract.js';
import type { MapBounds } from './web-map-contract.js';

type Link = { rel: string; href: string; type?: string; title?: string };
type ReadJson = <T>(url: string) => Promise<T>;

export type TileJson = {
  tiles: string[];
  vector_layers?: { id: string }[];
  attribution?: string;
  minzoom?: number;
  maxzoom?: number;
  scheme?: string;
};

const mercatorLimit = 85.0511287798066;

export async function readOgcTiles(root: string, read: ReadJson, readMatrix: ReadJson) {
  const unavailable = () => new Error('В описании публикации отсутствует поддерживаемая матричная сетка.');
  const collection = await read<{ links: Link[] }>(root + '?f=json');
  const listUrl = root + '/tiles?f=json';
  if (!collection.links.some(({ rel, href }) => rel === tilesRelation && href === listUrl)) throw unavailable();
  const list = await read<{ tilesets: { tileMatrixSetURI: string; links: Link[] }[] }>(listUrl);
  const set = list.tilesets.find(({ tileMatrixSetURI }) => tileMatrixSetURI === matrixSetUri);
  const setUrl = root + '/tiles/' + matrixSet;
  if (!set?.links.some(({ rel, href }) => rel === 'self' && (href === setUrl || href === setUrl + '?f=json'))) throw unavailable();
  const description = await read<{ links: Link[]; crs: string }>(setUrl + '?f=json');
  const definition = description.links.find(({ rel }) => rel === tilingSchemeRelation);
  const matrixUrl = definition && URL.parse(definition.href, setUrl);
  const tileJsonUrl = setUrl + '?f=tilejson';
  if (!matrixUrl || !isMatrixDefinition(matrixUrl, new URL(root)) || description.crs !== 'http://www.opengis.net/def/crs/EPSG/0/3857' ||
    !description.links.some(({ rel, href, title }) => rel === 'alternate' && title === 'TileJSON' && href === tileJsonUrl)) {
    throw unavailable();
  }
  // The provider registry is public and shared by publications, so this read uses no bearer token.
  const matrix = await readMatrix<{ id: string; tileMatrices: { id: string; tileWidth: number; tileHeight: number }[] }>(matrixUrl.href);
  const tileJson = await read<TileJson>(tileJsonUrl);
  const first = matrix.tileMatrices.find(({ id }) => id === String(tileJson.minzoom));
  const last = matrix.tileMatrices.find(({ id }) => id === String(tileJson.maxzoom));
  if (matrix.id !== matrixSet || first?.tileWidth !== 256 || first?.tileHeight !== 256 || !last ||
    tileJson.scheme !== 'xyz' || tileJson.tiles.length !== 1 || tileJson.tiles[0] !== xyzTileJsonTemplate(setUrl) ||
    !tileJson.vector_layers?.length) throw unavailable();
  return tileJson;
}

function mercatorLatitude(latitude: number) {
  return Math.asinh(Math.tan(latitude * Math.PI / 180));
}

function projectImage(image: ImageBitmap, south: number, north: number) {
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d')!;
  const top = mercatorLatitude(north);
  const height = top - mercatorLatitude(south);
  // Maps gives equal latitude intervals. MapLibre places the rows on a Web Mercator canvas.
  for (let row = 0; row < canvas.height; row++) {
    const latitude = Math.atan(Math.sinh(top - height * (row + 0.5) / canvas.height)) * 180 / Math.PI;
    const sourceRow = Math.max(0, Math.min(image.height - 1, (north - latitude) * image.height / (north - south) - 0.5));
    context.drawImage(image, 0, sourceRow, image.width, 1, 0, row, canvas.width, 1);
  }
  return canvas;
}

export async function readMapImage(root: string, bbox: MapBounds, read: ReadJson, readImage: (url: string) => Promise<Blob>) {
  const [west, south, east, north] = bbox;
  const bottom = Math.max(south, -mercatorLimit);
  const top = Math.min(north, mercatorLimit);
  const collection = await read<{ links: Link[] }>(root + '?f=json');
  const path = root + '/map';
  if (bottom >= top || !collection.links.some(({ href, type }) => href === path + '?f=png' && type === 'image/png')) {
    throw new Error('В описании публикации отсутствует поддерживаемое изображение карты.');
  }
  const address = new URL(path);
  address.search = new URLSearchParams({ f: 'png', bbox: [west, bottom, east, top].join(','),
    width: '512', height: '512' }).toString();
  const image = await createImageBitmap(await readImage(address.href));
  try {
    const canvas = projectImage(image, bottom, top);
    return { type: 'canvas', canvas, animate: false,
      coordinates: [[west, top], [east, top], [east, bottom], [west, bottom]] } satisfies CanvasSourceSpecification;
  } finally {
    image.close();
  }
}

export function drawMapImage(map: MapLibreMap, image: CanvasSourceSpecification) {
  map.addSource('publication', image);
  map.addLayer({ id: 'raster', type: 'raster', source: 'publication', paint: { 'raster-fade-duration': 0 } });
}
