import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { mapRelation, mapSize, validMapBbox } from './maps-profile.js';
import { mcpIdentityHeader } from './mcp-auth-contract.js';
import { getMapTool, mcpReadPort, type McpConfiguration } from './mcp-config.js';

const pngType = 'image/png';
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');
const pngHeaderBytes = 33;
const maxCollectionBytes = 1024 * 1024;
const maxInlinePngBytes = 2 * 1024 * 1024;
const worldBbox: [number, number, number, number] = [-180, -90, 180, 90];
const bboxShape = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const collectionShape = z.object({
  links: z.array(z.object({ rel: z.string(), href: z.string(), type: z.string().optional() })),
});
const mapRelations = new Set([mapRelation, mapRelation.replace('http:', 'https:'), '[ogc-rel:map]']);

function mapLink(document: unknown, collection: URL) {
  const parsed = collectionShape.safeParse(document);
  for (const link of parsed.data?.links ?? []) {
    if (!mapRelations.has(link.rel) || (link.type !== undefined && link.type !== pngType)) continue;
    const url = URL.parse(link.href, collection);
    if (url?.origin === collection.origin && url.pathname === `${collection.pathname}/map` &&
        !url.username && !url.password && !url.hash) return url;
  }
  throw new Error('Коллекция не объявляет доступную ссылку на PNG-карту');
}

function reportedBbox(response: Response) {
  const parts = response.headers.get('Content-Bbox')?.split(',') ?? [];
  const parsed = bboxShape.safeParse(parts.map((part) => part.trim() ? Number(part) : NaN));
  return parsed.data;
}

async function readMapBody(response: Response, maxBytes: number, checkPng?: (prefix: Buffer) => void) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Шлюз вернул пустой ответ');
  const chunks: Uint8Array[] = [];
  const prefix = checkPng && Buffer.alloc(pngHeaderBytes);
  let bytes = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      if (prefix && bytes < prefix.length) {
        prefix.set(chunk.value.subarray(0, prefix.length - bytes), bytes);
        if (bytes + chunk.value.byteLength >= prefix.length) checkPng!(prefix);
      }
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(chunk.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}

function validatePngHeader(prefix: Buffer, width: number, height: number) {
  if (!prefix.subarray(0, 8).equals(pngSignature) || prefix.readUInt32BE(8) !== 13 ||
      prefix.toString('ascii', 12, 16) !== 'IHDR' || prefix.readUInt32BE(16) !== width ||
      prefix.readUInt32BE(20) !== height) {
    throw new Error('Шлюз не вернул PNG запрошенного размера');
  }
}

async function readThroughGateway(publicUrl: URL, headers: HeadersInit, signal: AbortSignal) {
  const url = new URL(publicUrl.pathname + publicUrl.search, `http://caddy:${mcpReadPort}`);
  const response = await fetch(url, { headers, signal, redirect: 'error' });
  if (response.ok) return response;
  await response.body?.cancel();
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    throw new Error('Публикация не найдена');
  }
  if (response.status === 400) throw new Error('InvalidParameterValue: шлюз отклонил параметры карты');
  throw new Error(`Шлюз вернул HTTP ${response.status} при чтении карты`);
}

export function registerMapTool(server: McpServer, publications: McpConfiguration['publications'], confirmation?: string) {
  const side = z.number().int().min(mapSize.minimum).max(mapSize.maximum);
  server.registerTool(getMapTool, {
    description: 'Получить PNG-карту в выбранном охвате и ссылку на оригинал через шлюз.',
    inputSchema: z.strictObject({
      publication_id: z.string().min(1),
      bbox: bboxShape.optional().describe('Охват CRS84 в порядке запад, юг, восток, север'),
      width: side.optional(),
      height: side.optional(),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ publication_id, bbox = worldBbox, width = mapSize.width, height = mapSize.height },
    { mcpReq: { signal } }) => {
    const publication = publications.find(({ id }) => id === publication_id);
    if (!publication) throw new Error('Публикация не найдена');
    if (!validMapBbox(bbox)) throw new Error('InvalidParameterValue: укажите четыре возрастающие границы CRS84');
    if (width * height > mapSize.maximumArea) {
      throw new Error(`InvalidParameterValue: площадь карты не должна превышать ${mapSize.maximumArea} пикселей`);
    }
    const headers: HeadersInit = publication.access !== 'public' && confirmation ? { [mcpIdentityHeader]: confirmation } : {};
    const deadline = performance.now() + 30_000;
    const timeout = AbortSignal.timeout(30_000);
    const requestSignal = AbortSignal.any([signal, timeout]);
    try {
      const collection = new URL(publication.url);
      collection.searchParams.set('f', 'json');
      const document = await readThroughGateway(collection, headers, requestSignal);
      const metadata = await readMapBody(document, maxCollectionBytes);
      if (!metadata) throw new Error('Метаданные коллекции превышают 1 МиБ');
      const url = mapLink(JSON.parse(metadata.toString('utf8')), collection);
      url.search = new URLSearchParams({ f: 'png', bbox: bbox.join(','), width: String(width), height: String(height) }).toString();
      const response = await readThroughGateway(url, headers, requestSignal);
      const media_type = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim();
      const bounds = reportedBbox(response);
      const crs = response.headers.get('Content-Crs');
      if (media_type !== pngType) {
        await response.body?.cancel();
        throw new Error('Шлюз не вернул PNG');
      }
      if (!bounds || !crs) {
        await response.body?.cancel();
        throw new Error('Шлюз не сообщил фактический охват или CRS карты');
      }
      const png = await readMapBody(response, maxInlinePngBytes, (prefix) => validatePngHeader(prefix, width, height));
      if (png && (png.length < pngHeaderBytes + pngEnd.length || !png.subarray(-pngEnd.length).equals(pngEnd))) {
        throw new Error('Шлюз вернул неполный PNG');
      }
      const data = png?.toString('base64');
      if (performance.now() >= deadline) throw new Error('Истёк срок чтения карты');
      const result = { url: url.href, media_type, bbox: bounds, crs };
      return {
        structuredContent: result,
        content: [
          { type: 'text' as const, text: JSON.stringify(result) },
          ...(data === undefined ? [] : [{ type: 'image' as const, data, mimeType: pngType }]),
        ],
      };
    } catch (error) {
      if (timeout.aborted || performance.now() >= deadline) {
        throw new Error('Время чтения карты истекло. Повторите запрос или уменьшите размер.');
      }
      throw error;
    }
  });
}
