import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { describeTilesetTool, getTileTool } from './mcp-config.js';
import { checkTile, tileResult } from './mcp-tile-read.js';
import { publicationRequest, readPublicationJson, readWithinDeadline, type McpPublication } from './mcp-publication-read.js';
import { matrixSet, maxTileMatrix, vectorTileType } from './tiles-profile.js';

const tilingSchemeRelation = 'http://www.opengis.net/def/rel/ogc/1.0/tiling-scheme';
const tileTypes = new Set([vectorTileType]);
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


function tileMatrix(value: string) {
  if (!/^(0|[1-9][0-9]?)$/.test(value) || Number(value) > maxTileMatrix) {
    throw new Error(`tile_matrix: допустимы идентификаторы от 0 до ${maxTileMatrix}`);
  }
  return Number(value);
}

export function registerTilesTools(server: McpServer, publications: McpPublication[], confirmation?: string) {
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
  }, ({ publication_id, tile_matrix_set_id }, { mcpReq: { signal } }) => readWithinDeadline(signal, 'Tiles', async (deadline) => {
    const { publication, tileset } = resource(publication_id, tile_matrix_set_id);
    const request = publicationRequest(publication, confirmation, deadline, 'Tiles');
    const description = tilesetMetadata.parse(await readPublicationJson(await request(new URL(tileset.href + '?f=json')), 'Tiles'));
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
    const grid = matrixDefinition.parse(await readPublicationJson(await request(definitionUrl), 'Tiles'));
    const matrices = grid.tileMatrices.filter(({ id }) => /^(0|[1-9][0-9]?)$/.test(id) && Number(id) <= maxTileMatrix)
      .map(({ id, matrixWidth, matrixHeight, tileWidth, tileHeight }) =>
        ({ id, width: matrixWidth, height: matrixHeight, tile_width: tileWidth, tile_height: tileHeight }));
    const tilejsonUrl = tileset.href + '?f=tilejson';
    const alternate = description.links.find(({ rel, title }) => rel === 'alternate' && title === 'TileJSON');
    let tilejson;
    if (alternate) {
      if (alternate.href !== tilejsonUrl) throw new Error('Публикация объявляет недоступную ссылку TileJSON');
      tilejson = tileJsonDocument.parse(await readPublicationJson(await request(new URL(tilejsonUrl)), 'Tiles'));
      if (tilejson.tiles[0] !== tileset.href + '/{z}/{y}/{x}?f=mvt') {
        throw new Error('TileJSON не содержит канонический шаблон этой публикации');
      }
    }
    return tileResult({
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
    const tile = await readWithinDeadline(signal, 'Tiles', async (deadline) =>
      checkTile(await publicationRequest(publication, confirmation, deadline, 'Tiles')(url, vectorTileType), tileTypes, vectorTileType));
    return tileResult({ url: url.href, ...tile });
  });
}
