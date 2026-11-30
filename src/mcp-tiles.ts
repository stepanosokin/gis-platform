import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { mcpIdentityHeader } from './mcp-auth-contract.js';
import { describeTilesetTool, getTileTool, mcpReadPort, type McpConfiguration } from './mcp-config.js';
import { matrixSet, maxTileMatrix, vectorTileType } from './tiles-profile.js';

const tilingSchemeRelation = 'http://www.opengis.net/def/rel/ogc/1.0/tiling-scheme';
const maxMetadataBytes = 1024 * 1024;
const tilesetMetadata = z.object({
  crs: z.string(),
  links: z.array(z.object({ rel: z.string(), href: z.string(), type: z.string().optional(), title: z.string().optional() })),
});
const matrixDefinition = z.object({
  id: z.literal(matrixSet),
  tileMatrices: z.array(z.object({
    id: z.string(), matrixWidth: z.number().int().positive(), matrixHeight: z.number().int().positive(),
    tileWidth: z.number().int().positive(), tileHeight: z.number().int().positive(),
  })),
});
const tileJsonDocument = z.object({
  tilejson: z.string(), name: z.string().optional(), description: z.string().optional(), scheme: z.literal('xyz'),
  minzoom: z.number().int(), maxzoom: z.number().int(), tiles: z.array(z.string()).length(1),
  vector_layers: z.array(z.object({ id: z.string(), fields: z.record(z.string(), z.string()) })),
});
const tilesetInput = z.strictObject({ publication_id: z.string().min(1), tile_matrix_set_id: z.string() });

type TilesPublication = McpConfiguration['publications'][number];

function result(value: Record<string, unknown>) {
  return { structuredContent: value, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

async function metadata(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Шлюз не вернул метаданные Tiles');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    bytes += chunk.value.byteLength;
    if (bytes > maxMetadataBytes) {
      await reader.cancel();
      throw new Error('Метаданные Tiles превышают 1 МиБ');
    }
    chunks.push(chunk.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
  } catch {
    throw new Error('Шлюз вернул некорректные метаданные Tiles');
  }
}

function tilesRequest(publication: TilesPublication, confirmation: string | undefined, signal: AbortSignal) {
  return async (url: URL, accept = 'application/json') => {
    const internal = new URL(url.pathname + url.search, `http://caddy:${mcpReadPort}`);
    const headers = { Accept: accept,
      ...(publication.access !== 'public' && confirmation && { [mcpIdentityHeader]: confirmation }) };
    const response = await fetch(internal, { headers, signal, redirect: 'error' });
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      throw new Error('Публикация не найдена');
    }
    throw new Error(`Шлюз вернул HTTP ${response.status} при чтении Tiles`);
  };
}

async function readWithinDeadline<T>(signal: AbortSignal, read: (signal: AbortSignal) => Promise<T>) {
  const timeout = AbortSignal.timeout(30_000);
  try {
    return await read(AbortSignal.any([signal, timeout]));
  } catch (error) {
    if (timeout.aborted) throw new Error('Время чтения Tiles истекло. Повторите запрос.');
    throw error;
  }
}

async function checkTile(response: Response) {
  if (response.status === 204) return true;
  if (response.status !== 200 || response.headers.get('Content-Type')?.split(';', 1)[0] !== vectorTileType || !response.body) {
    await response.body?.cancel();
    throw new Error('Шлюз не вернул векторный тайл MVT');
  }
  const reader = response.body.getReader();
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      if (chunk.value.byteLength) return false;
    }
  } finally {
    await reader.cancel();
  }
  throw new Error('Шлюз вернул пустой ответ с кодом HTTP 200 вместо MVT');
}

function tileMatrix(value: string) {
  if (!/^(0|[1-9][0-9]?)$/.test(value) || Number(value) > maxTileMatrix) {
    throw new Error(`tile_matrix: допустимы идентификаторы от 0 до ${maxTileMatrix}`);
  }
  return Number(value);
}

export function registerTilesTools(server: McpServer, publications: TilesPublication[], confirmation?: string) {
  function resource(publicationId: string, matrixSetId: string) {
    const publication = publications.find(({ id }) => id === publicationId);
    if (!publication) throw new Error('Публикация не найдена');
    if (matrixSetId !== matrixSet) throw new Error(`tile_matrix_set_id: доступен ${matrixSet}`);
    return { publication, tileset: new URL(`${publication.url}/tiles/${matrixSet}`) };
  }

  server.registerTool(describeTilesetTool, {
    description: 'Прочитать описание матричной сетки OGC API — Tiles и ссылки для получения векторных тайлов.',
    annotations: { readOnlyHint: true },
    inputSchema: tilesetInput,
  }, ({ publication_id, tile_matrix_set_id }, { mcpReq: { signal } }) => readWithinDeadline(signal, async (deadline) => {
    const { publication, tileset } = resource(publication_id, tile_matrix_set_id);
    const request = tilesRequest(publication, confirmation, deadline);
    const description = tilesetMetadata.parse(await metadata(await request(new URL(tileset.href + '?f=json'))));
    const root = tileset.pathname.slice(0, tileset.pathname.lastIndexOf('/collections/'));
    const definition = description.links.find(({ rel }) => rel === tilingSchemeRelation);
    const definitionUrl = definition && URL.parse(definition.href, tileset);
    if (!definitionUrl || definitionUrl.origin !== tileset.origin || definitionUrl.username || definitionUrl.password ||
        definitionUrl.hash || definitionUrl.search ||
        !['TileMatrixSets', 'tileMatrixSets'].some((segment) =>
          definitionUrl.pathname === `${root}/${segment}/${matrixSet}`)) {
      throw new Error('Публикация не объявляет доступное определение матричной сетки');
    }
    const tileTemplate = tileset.href + '/{tileMatrix}/{tileRow}/{tileCol}?f=mvt';
    if (!description.links.some(({ rel, type, href }) => rel === 'item' && type === vectorTileType && href === tileTemplate)) {
      throw new Error('Публикация не объявляет доступный шаблон ссылки на MVT');
    }
    const grid = matrixDefinition.parse(await metadata(await request(definitionUrl)));
    const matrices = grid.tileMatrices.filter(({ id }) => /^(0|[1-9][0-9]?)$/.test(id) && Number(id) <= maxTileMatrix)
      .map(({ id, matrixWidth, matrixHeight, tileWidth, tileHeight }) =>
        ({ id, width: matrixWidth, height: matrixHeight, tile_width: tileWidth, tile_height: tileHeight }));
    const tilejsonUrl = tileset.href + '?f=tilejson';
    const alternate = description.links.find(({ rel, title }) => rel === 'alternate' && title === 'TileJSON');
    let tilejson;
    if (alternate) {
      if (alternate.href !== tilejsonUrl) throw new Error('Публикация объявляет недоступную ссылку TileJSON');
      tilejson = tileJsonDocument.parse(await metadata(await request(new URL(tilejsonUrl))));
      if (tilejson.tiles[0] !== tileset.href + '/{z}/{y}/{x}?f=mvt') {
        throw new Error('TileJSON не содержит канонический шаблон этой публикации');
      }
    }
    return result({
      tile_matrix_set_id, crs: description.crs, matrices, definition_url: definitionUrl.href,
      tile_template: tileTemplate, formats: [vectorTileType], ...(tilejson && { tilejson_url: tilejsonUrl, tilejson }),
    });
  }));

  server.registerTool(getTileTool, {
    description: 'Получить URL векторного тайла OGC API — Tiles по матрице, строке и столбцу.',
    annotations: { readOnlyHint: true },
    inputSchema: tilesetInput.extend({ tile_matrix: z.string(), tile_row: z.number().int(), tile_col: z.number().int() }),
  }, async ({ publication_id, tile_matrix_set_id, tile_matrix, tile_row, tile_col }, { mcpReq: { signal } }) => {
    const { publication, tileset } = resource(publication_id, tile_matrix_set_id);
    const size = 2 ** tileMatrix(tile_matrix);
    if (tile_row < 0 || tile_row >= size) throw new Error(`tile_row: допустимы индексы от 0 до ${size - 1}`);
    if (tile_col < 0 || tile_col >= size) throw new Error(`tile_col: допустимы индексы от 0 до ${size - 1}`);
    const url = new URL(`${tileset.href}/${tile_matrix}/${tile_row}/${tile_col}?f=mvt`);
    const empty = await readWithinDeadline(signal, async (deadline) =>
      checkTile(await tilesRequest(publication, confirmation, deadline)(url, vectorTileType)));
    return result({ url: url.href, media_type: vectorTileType, empty });
  });
}
