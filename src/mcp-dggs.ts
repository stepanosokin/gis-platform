import type { McpServer } from '@modelcontextprotocol/server';
import { getResolution, isValidCell } from 'h3-js';
import { z } from 'zod';
import { dggsDataRoute, dggsDepthPattern } from './dggs-profile.js';
import { getZoneDataTool, getZoneInfoTool, queryZonesTool } from './mcp-config.js';
import { publicationRequest, PublicationSizeError, readPublicationJson, readWithinDeadline, type McpPublication } from './mcp-publication-read.js';

const protocol = 'DGGS';
const definitionUrl = 'https://h3geo.org/';
const pageBytes = 32 * 1024 * 1024;
const zoneLevel = z.number().int().min(0).max(15);
const bbox = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const link = z.object({ rel: z.string(), type: z.string().optional(), title: z.string().optional(), href: z.string() });
const linkTemplate = link.omit({ href: true }).extend({ uriTemplate: z.string() });
const systemsList = z.object({ dggrs: z.array(z.object({ id: z.string() })) });
const h3Description = z.object({ id: z.literal('h3'), title: z.string(), description: z.string(), crs: z.string(),
  uri: z.literal(definitionUrl), maxRefinementLevel: zoneLevel, defaultDepth: zoneLevel,
  links: z.array(link), linkTemplates: z.array(linkTemplate) });

const position = z.tuple([z.number(), z.number()]);
const polygonCoordinates = z.array(z.array(position));
const polygon = z.discriminatedUnion('type', [
  z.object({ type: z.literal('Polygon'), coordinates: polygonCoordinates }),
  z.object({ type: z.literal('MultiPolygon'), coordinates: z.array(polygonCoordinates) }),
]);
const zoneInfo = z.looseObject({ id: z.string(), level: zoneLevel, geometry: polygon, links: z.array(link) });
const zoneCollection = z.object({ type: z.literal('FeatureCollection'), features: z.array(z.looseObject({
  type: z.literal('Feature'), geometry: polygon, properties: z.looseObject({ zoneId: z.string() }),
})) });
const zoneData = z.looseObject({ zoneId: z.string(), depths: z.array(zoneLevel), values: z.record(z.string(), z.array(z.unknown())) });

function findResolution(publication: McpPublication) {
  const resolution = publication.protocol_metadata.systems?.[0]?.resolution;
  if (resolution === undefined) throw new Error('Разрешение снимка H3 недоступно');
  return resolution;
}

export function describeDggs(publication: McpPublication, signal: AbortSignal, confirmation?: string) {
  return readWithinDeadline(signal, protocol, async (deadline) => {
    const request = publicationRequest(publication, confirmation, deadline, protocol);
    const systemsUrl = `${publication.url}/dggs`;
    const systems = systemsList.parse(await readPublicationJson(await request(new URL(systemsUrl)), protocol));
    if (!systems.dggrs.some(({ id }) => id === 'h3')) throw new Error('Публикация DGGS не объявляет H3');

    const systemUrl = `${systemsUrl}/h3`;
    const zonesUrl = `${systemUrl}/zones`;
    const description = h3Description.parse(await readPublicationJson(await request(new URL(systemUrl)), protocol));
    const resolution = findResolution(publication);
    if (description.maxRefinementLevel !== resolution) throw new Error('Описание H3 не соответствует разрешению снимка');
    return { ...publication.protocol_metadata, systems_url: systemsUrl, systems: [{ ...description, url: systemUrl, resolution,
      links: description.links.filter(({ href }) => [systemUrl, definitionUrl, zonesUrl].includes(href)),
      linkTemplates: description.linkTemplates.filter(({ uriTemplate }) =>
        [`${zonesUrl}/{zoneId}`, `${zonesUrl}/{zoneId}/data`].includes(uriTemplate)),
    }] };
  });
}

function dggsResult(value: Record<string, unknown>) {
  const text = JSON.stringify(value);
  const bytes = Buffer.byteLength(text);
  if (bytes > pageBytes) throw new PublicationSizeError();
  // Large pages are sent once as structured content to avoid duplicating the GeoJSON on the wire.
  return { structuredContent: value, content: bytes <= 1024 * 1024 ? [{ type: 'text' as const, text }] : [] };
}

const zoneId = z.string().regex(/^[0-9a-f]{15}$/).refine(isValidCell, 'zone_id: укажите действительный индекс ячейки H3');
const publicationInput = z.strictObject({ publication_id: z.string().min(1) });
const zoneInput = publicationInput.extend({ zone_id: zoneId });
const depthsInput = z.union([zoneLevel, z.string().max(128).regex(new RegExp(dggsDepthPattern)),
  z.array(z.union([zoneLevel, z.string().max(5).regex(/^\d{1,2}(-\d{1,2})?$/)])).min(1).max(16)]);

function depthQuery(depth: z.infer<typeof depthsInput>, max: number) {
  const parts = Array.isArray(depth) ? depth.map(String) : String(depth).split(',');
  for (const part of parts) {
    const [from, to = from] = part.split('-').map(Number);
    if (from === undefined || to === undefined || from > to || to > max) {
      throw new Error('zone_depth: глубины должны возрастать в диапазоне исходной зоны и разрешения снимка');
    }
  }
  return parts.join(',');
}

function readDggsPage(publication: McpPublication, url: URL, signal: AbortSignal, confirmation: string | undefined,
  schema: typeof zoneInfo | typeof zoneCollection | typeof zoneData, accept: string, empty: Record<string, unknown>,
  project: (result: Record<string, unknown>) => Record<string, unknown> = (result) => result) {
  return readWithinDeadline(signal, protocol, async (deadline) => {
    const request = publicationRequest(publication, confirmation, deadline, protocol);
    const response = await request(url, accept);
    if (response.status === 204) return dggsResult(empty);
    try {
      return dggsResult(project(schema.parse(await readPublicationJson(response, protocol, pageBytes))));
    } catch (error) {
      if (!(error instanceof PublicationSizeError)) throw error;
      const advice = schema === zoneCollection ? 'Разбейте bbox на меньшие окна и объедините зоны по zoneId.'
        : 'Откройте полные данные по ссылке через шлюз.';
      return dggsResult({ incomplete: true, url: url.href, message: `Ответ превышает 32 МиБ. ${advice}` });
    }
  });
}

export function registerDggsTools(server: McpServer, publications: McpPublication[], confirmation?: string) {
  function findPublication(id: string) {
    const publication = publications.find((item) => item.id === id);
    if (!publication) throw new Error('Публикация не найдена');
    return publication;
  }

  server.registerTool(getZoneInfoTool, {
    description: 'Прочитать геометрию и ссылки зоны H3.', inputSchema: zoneInput, annotations: { readOnlyHint: true },
  }, ({ publication_id, zone_id }, { mcpReq: { signal } }) => {
    const publication = findPublication(publication_id);
    const url = new URL(`${publication.url}${dggsDataRoute}/${zone_id}`);
    const empty = { zoneId: zone_id, empty: true, message: 'Нет данных' };
    return readDggsPage(publication, url, signal, confirmation, zoneInfo, 'application/json', empty, (result) => {
      const zone = zoneInfo.parse(result);
      if (zone.id !== zone_id || zone.level !== getResolution(zone_id)) throw new Error('Шлюз вернул другую зону H3');
      return { ...zone, links: zone.links.filter(({ href }) =>
        href === `${publication.url}/dggs` || href === `${url.href}/data`) };
    });
  });

  server.registerTool(queryZonesTool, {
    description: 'Найти полигоны H3 в bbox CRS84 на уровне снимка. Лимит применяется к кандидатам. Для полного обхода используйте небольшие окна и объединяйте по zoneId.',
    inputSchema: publicationInput.extend({ bbox, zone_level: zoneLevel, limit: z.number().int().min(1).max(99_999).optional() }),
    annotations: { readOnlyHint: true },
  }, ({ publication_id, bbox: bounds, zone_level, limit = 1000 }, { mcpReq: { signal } }) => {
    const publication = findPublication(publication_id);
    if (zone_level !== findResolution(publication)) throw new Error('zone_level: укажите разрешение снимка H3');
    const [west, south, east, north] = bounds;
    if (west < -180 || east > 180 || south < -90 || north > 90 || west >= east || south >= north) {
      throw new Error('bbox: задайте возрастающие границы запад, юг, восток, север в CRS84');
    }
    const url = new URL(`${publication.url}${dggsDataRoute}`);
    url.search = new URLSearchParams({ bbox: bounds.join(','), 'zone-level': String(zone_level),
      'compact-zones': 'false', geometry: 'zone-region', f: 'geojson', limit: String(limit) }).toString();
    return readDggsPage(publication, url, signal, confirmation, zoneCollection, 'application/geo+json',
      { type: 'FeatureCollection', features: [] });
  });

  server.registerTool(getZoneDataTool, {
    description: 'Прочитать показатели H3 на глубине, диапазоне или списке глубин. По умолчанию глубина 0.',
    inputSchema: zoneInput.extend({ zone_depth: depthsInput.optional() }), annotations: { readOnlyHint: true },
  }, ({ publication_id, zone_id, zone_depth = 0 }, { mcpReq: { signal } }) => {
    const publication = findPublication(publication_id);
    const maxDepth = findResolution(publication) - getResolution(zone_id);
    const url = new URL(`${publication.url}${dggsDataRoute}/${zone_id}/data`);
    url.searchParams.set('zone-depth', depthQuery(zone_depth, maxDepth));
    const empty = { zoneId: zone_id, empty: true, message: 'Нет данных' };
    return readDggsPage(publication, url, signal, confirmation, zoneData, 'application/json', empty, (result) => {
      if (result.zoneId !== zone_id) throw new Error('Шлюз вернул данные другой зоны H3');
      return result;
    });
  });
}
