import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { checkTileJson, maxXyzTileIndex, maxXyzZoom } from './martin-profile.js';
import { getTileJsonTool, getXyzTileTool } from './mcp-config.js';
import { checkTile, tileResult } from './mcp-tile-read.js';
import { publicationRequest, readPublicationJson, readWithinDeadline, type McpPublication } from './mcp-publication-read.js';
import { vectorTileType } from './tiles-profile.js';

const martin = 'Martin';
const tileTypes = new Set([vectorTileType, 'application/x-protobuf', 'image/png', 'image/jpeg', 'image/webp', 'image/avif']);
const archiveTypes = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'], ['avif', 'image/avif'],
]);
const publicationInput = z.strictObject({ publication_id: z.string().min(1) });
const vectorLayer = z.object({
  id: z.string().min(1), fields: z.record(z.string(), z.string()), description: z.string().optional(),
  minzoom: z.number().int().optional(), maxzoom: z.number().int().optional(),
});
const coordinates = z.union([z.array(z.number()), z.string().transform((value) =>
  value.split(',').map((part) => part.trim() === '' ? NaN : Number(part)))])
  .pipe(z.array(z.number()));
const tileJson = z.object({
  tilejson: z.string(),
  tiles: z.array(z.string()).length(1),
  scheme: z.literal('xyz').default('xyz'),
  vector_layers: z.array(vectorLayer).nullish(),
  name: z.string().optional(), description: z.string().optional(), attribution: z.string().optional(),
  version: z.string().optional(), format: z.string().optional(),
  minzoom: z.number().int().optional(), maxzoom: z.number().int().optional(),
  bounds: coordinates.refine((value) => value.length === 4).optional(),
  center: coordinates.refine((value) => value.length === 3).optional(),
});

async function readTileJson(publication: McpPublication, request: ReturnType<typeof publicationRequest>) {
  const response = await request(new URL(publication.url));
  const document = await readPublicationJson(response, martin);
  checkTileJson(JSON.stringify(document), publication.url, publication.id, 'archive');
  return tileJson.parse(document);
}

function archiveMediaType(document: z.output<typeof tileJson>) {
  if (document.vector_layers?.length) return vectorTileType;
  return document.format ? archiveTypes.get(document.format) ?? null : null;
}

export function registerMartinTools(server: McpServer, publications: McpPublication[], confirmation?: string) {
  function findPublication(id: string) {
    const publication = publications.find((entry) => entry.id === id);
    if (!publication) throw new Error('Публикация не найдена');
    return publication;
  }

  server.registerTool(getTileJsonTool, {
    description: 'Получить TileJSON Martin с каноническим шаблоном XYZ и исходными идентификаторами слоёв.',
    annotations: { readOnlyHint: true },
    inputSchema: publicationInput,
  }, ({ publication_id }, { mcpReq: { signal } }) => readWithinDeadline(signal, martin, async (deadline) => {
    const publication = findPublication(publication_id);
    const request = publicationRequest(publication, confirmation, deadline, martin);
    return tileResult({ url: publication.url, tilejson: await readTileJson(publication, request) });
  }));

  server.registerTool(getXyzTileTool, {
    description: 'Получить URL тайла Martin по целым координатам XYZ. Столбец x растёт на восток, строка y — на юг.',
    annotations: { readOnlyHint: true },
    inputSchema: publicationInput.extend({
      z: z.number().int().min(0).max(maxXyzZoom), x: z.number().int(), y: z.number().int(),
    }),
  }, ({ publication_id, z: zoom, x, y }, { mcpReq: { signal } }) => {
    const publication = findPublication(publication_id);
    const maxIndex = Math.min(2 ** zoom - 1, maxXyzTileIndex);
    if (x < 0 || x > maxIndex) throw new Error(`x: индекс должен быть от 0 до ${maxIndex}`);
    if (y < 0 || y > maxIndex) throw new Error(`y: индекс должен быть от 0 до ${maxIndex}`);
    const url = new URL(`${publication.url}/${zoom}/${x}/${y}`);
    return readWithinDeadline(signal, martin, async (deadline) => {
      const request = publicationRequest(publication, confirmation, deadline, martin);
      const response = await request(url, [...tileTypes].join(', '));
      const tile = await checkTile(response, tileTypes, publication.protocol_metadata.media_type);
      if (tile.empty && tile.media_type === null) tile.media_type = archiveMediaType(await readTileJson(publication, request));
      return tileResult({ url: url.href, ...tile });
    });
  });
}
