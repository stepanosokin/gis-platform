import { z } from 'zod';
import { ResourceNotFoundError, ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import { getFeatureTool, mcpReadPort, queryFeaturesTool, type McpConfiguration } from './mcp-config.js';
import { mcpIdentityHeader } from './mcp-auth-contract.js';

// Node 24 preserves the source of JSON primitives. Keep exact numeric tokens on the MCP wire.
const exactJson = JSON as unknown as {
  parse(text: string, reviver: (key: string, value: unknown, context?: { source?: string }) => unknown): unknown;
  rawJSON(source: string): object;
  isRawJSON(value: unknown): boolean;
};
const rawNumber = z.unknown().refine(exactJson.isRawJSON).meta({ type: 'number' });
const maxFeatureBytes = 32 * 1024 * 1024;
const providerDeadlineMs = 30_000;
const featureMimeType = 'application/geo+json';

const feature = z.looseObject({
  type: z.literal('Feature'),
  id: z.union([z.string(), z.number(), rawNumber]),
  geometry: z.record(z.string(), z.unknown()).nullable(),
  properties: z.record(z.string(), z.unknown()).nullable(),
});

class OversizedResponse extends Error {}
class FeaturesGatewayError extends Error {}
class FeatureNotFound extends Error {}

async function readText(response: Response, maxBytes: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Шлюз вернул пустой ответ');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    bytes += chunk.value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new OversizedResponse();
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}

function parseGeoJson(text: string) {
  return exactJson.parse(text, (_key, value, context) => {
    if (typeof value === 'number' && context?.source && String(value) !== context.source) {
      return exactJson.rawJSON(context.source);
    }
    return value;
  });
}

type FeaturesPublication = McpConfiguration['publications'][number];
type FeaturesLimits = NonNullable<McpConfiguration['featuresLimits']>;

function gatewayItemsRequest(publicUrl: URL, publication: FeaturesPublication, confirmation?: string) {
  return { url: new URL(publicUrl.pathname + publicUrl.search, `http://caddy:${mcpReadPort}`),
    headers: new Headers(publication.access !== 'public' && confirmation ? { [mcpIdentityHeader]: confirmation } : {}) };
}

function featureUrl(publication: FeaturesPublication, id: string | number) {
  const collection = new URL(publication.url);
  return new URL(`${collection.pathname}/items/${encodeURIComponent(id)}?f=json`, collection);
}

async function readFeature(publication: FeaturesPublication, publicUrl: URL, signal: AbortSignal, confirmation?: string) {
  const { url, headers } = gatewayItemsRequest(publicUrl, publication, confirmation);
  const timeout = AbortSignal.timeout(providerDeadlineMs);
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, timeout]), headers });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw new FeatureNotFound('Публикация не найдена');
      if (response.status === 404) throw new FeatureNotFound('Объект не найден');
      throw new Error(`Шлюз вернул HTTP ${response.status} при чтении объекта`);
    }
    const text = await readText(response, maxFeatureBytes);
    return { text, feature: feature.parse(parseGeoJson(text)) };
  } catch (error) {
    if (timeout.aborted) throw new Error('Время чтения объекта истекло. Повторите запрос.');
    if (error instanceof OversizedResponse) {
      throw new Error(`Объект больше 32 МиБ. Полный объект доступен через шлюз: ${publicUrl.href}`);
    }
    if (error instanceof TypeError) throw new Error('Не удалось прочитать ответ шлюза');
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      throw new Error('Шлюз не вернул объект GeoJSON');
    }
    throw error;
  }
}

function featureResourceUri(authority: string, publicationId: string, featureId: string | number) {
  return `gis-feature://${authority}/publications/${encodeURIComponent(publicationId)}/items/${encodeURIComponent(featureId)}`;
}

function readResourceId(value: unknown) {
  if (typeof value !== 'string') return null;
  try {
    const id = decodeURIComponent(value);
    return id && id !== '.' && id !== '..' ? id : null;
  } catch {
    return null;
  }
}

export function registerFeatureResources(server: McpServer, publications: FeaturesPublication[], authority: string,
  confirmation?: string) {
  const template = new ResourceTemplate(`gis-feature://${authority}/publications/{publication_id}/items/{feature_id}`, { list: undefined });
  server.registerResource('GIS Platform Feature', template, {
    description: 'Объект GeoJSON. Данные и актуальные права проверяются при каждом чтении.', mimeType: featureMimeType,
    cacheHint: { ttlMs: 0, cacheScope: 'private' },
  }, async (uri, { publication_id, feature_id }, { mcpReq: { signal } }) => {
    const publicationId = readResourceId(publication_id);
    const featureId = readResourceId(feature_id);
    const publication = publications.find(({ id }) => id === publicationId);
    const missing = () => new ResourceNotFoundError(uri.href, 'Ресурс не найден');
    if (!publication || featureId === null || uri.href !== featureResourceUri(authority, publication.id, featureId)) {
      throw missing();
    }
    try {
      const { text } = await readFeature(publication, featureUrl(publication, featureId), signal, confirmation);
      return { contents: [{ uri: uri.href, mimeType: featureMimeType, text }] };
    } catch (error) {
      if (error instanceof FeatureNotFound) throw missing();
      throw error;
    }
  });
}

export function registerFeaturesTool(server: McpServer, publications: FeaturesPublication[], confirmation?: string,
  resourceAuthority?: string) {
  server.registerTool(getFeatureTool, {
    description: 'Прочитать объект GeoJSON по ID в доступной публикации OGC API — Features.',
    inputSchema: z.object({
      publication_id: z.string().min(1),
      feature_id: z.union([z.string().min(1).refine((id) => id !== '.' && id !== '..'),
        z.number().refine((id) => !Number.isInteger(id) || Number.isSafeInteger(id), 'Передайте длинный числовой ID строкой')]),
    }),
    outputSchema: feature,
    annotations: { readOnlyHint: true },
  }, async ({ publication_id, feature_id }, { mcpReq: { signal } }) => {
    const publication = publications.find(({ id }) => id === publication_id);
    if (!publication) throw new Error('Публикация не найдена');

    const publicUrl = featureUrl(publication, feature_id);
    const { text, feature } = await readFeature(publication, publicUrl, signal, confirmation);
    return {
      content: [{ type: 'text' as const, text }, ...(resourceAuthority ? [
        { type: 'text' as const, text: JSON.stringify({ gateway_url: publicUrl.href }) },
        { type: 'resource_link' as const, uri: featureResourceUri(resourceAuthority, publication_id, feature_id),
          name: String(feature_id), mimeType: featureMimeType },
      ] : [])],
      structuredContent: feature,
    };
  });
}

const query = z.strictObject({
  publication_id: z.string().min(1),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).describe('Запад, юг, восток, север в CRS84').optional(),
  datetime: z.string().min(1).max(256).describe('Момент или интервал времени').optional(),
  cql2_text: z.string().min(1).max(4096).describe('Выражение CQL2 Text для PostGIS').optional(),
  cql2_json: z.record(z.string(), z.unknown())
    .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 32_768)
    .describe('Выражение CQL2 JSON для PostGIS').optional(),
  limit: z.number().int().min(1).max(2_147_483_647).optional(),
});
const queryState = z.strictObject({ query, offset: z.number().int().min(0) });
const input = query.partial().extend({ cursor: z.string().max(131072).regex(/^[A-Za-z0-9_-]+$/).optional() });
const resultSchema = z.object({
  type: z.literal('FeatureCollection'),
  features: z.array(feature),
  next_cursor: z.string().optional(),
  incomplete: z.literal(true).optional(),
  message: z.string().optional(),
  url: z.url().optional(),
});
const collectionPage = resultSchema.pick({ type: true, features: true }).extend({
  numberMatched: z.union([z.number().int().nonnegative(), rawNumber]).optional(),
  links: z.array(z.object({ rel: z.string() })).optional(),
});

function parseQuery({ cursor, ...params }: z.infer<typeof input>) {
  if (!cursor) {
    if (params.publication_id === undefined) throw new Error('Передайте publication_id или cursor');
    return { query: query.parse(params), offset: 0 };
  }
  if (Object.keys(params).length) throw new Error('Передавайте курсор без других параметров');
  try {
    return queryState.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch {
    throw new Error('Недействительный курсор Features');
  }
}

function featuresResult(result: z.infer<typeof resultSchema>) {
  // Structured content carries the complete GeoJSON page without duplicating it in the wire payload.
  return { content: [], structuredContent: result };
}

function itemsUrl(publication: FeaturesPublication, params: z.infer<typeof query>, offset: number, limit: number) {
  const url = new URL(`${publication.url}/items`);
  url.search = new URLSearchParams({ f: 'json', offset: String(offset), limit: String(limit) }).toString();
  if (params.bbox) url.searchParams.set('bbox', params.bbox.join(','));
  if (params.datetime) url.searchParams.set('datetime', params.datetime);
  if (params.cql2_text) {
    url.searchParams.set('filter-lang', 'cql2-text');
    url.searchParams.set('filter', params.cql2_text);
  }
  if (params.cql2_json) url.searchParams.set('filter-lang', 'cql2-json');
  return url;
}

async function readPage(url: URL, options: RequestInit, maxBytes: number) {
  const response = await fetch(url, { ...options, redirect: 'error' });
  if (!response.ok) {
    const reason = await readText(response, 4096).then((body) => {
      const error = JSON.parse(body);
      const code = typeof error.code === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(error.code) ? `: ${error.code}` : '';
      const description = response.status === 400 && typeof error.description === 'string'
        ? ` (${error.description.slice(0, 200)})` : '';
      return code + description;
    }).catch(() => '');
    if (response.status === 401 || response.status === 403) throw new FeaturesGatewayError('Публикация не найдена');
    throw new FeaturesGatewayError(`Шлюз вернул HTTP ${response.status}${reason} при чтении Features`);
  }
  // Allow bounded space for upstream links and metadata, which are not part of an MCP page.
  const body = await readText(response, maxBytes + 512 * 1024);
  return collectionPage.parse(parseGeoJson(body));
}

function boundedPage(page: z.infer<typeof collectionPage>, state: z.infer<typeof queryState>, size: number, maxBytes: number) {
  const features = page.features.slice(0, size);
  const matched = Number(JSON.stringify(page.numberMatched));
  const hasMore = (count: number) => count < page.features.length || (Number.isSafeInteger(matched)
    ? matched > state.offset + count
    : Boolean(page.links?.some(({ rel }) => rel === 'next')));
  const cursor = (count: number) => hasMore(count) && count > 0
    ? Buffer.from(JSON.stringify({ query: { ...state.query, limit: size }, offset: state.offset + count })).toString('base64url')
    : undefined;
  const result = { type: page.type, features, next_cursor: cursor(features.length) };
  if (features.length === 0 && hasMore(0)) {
    return { ...result, incomplete: true as const, message: 'Провайдер не вернул следующую запись. Сузьте запрос.' };
  }
  if (Buffer.byteLength(JSON.stringify(result)) <= maxBytes) return result;
  let featureBytes = Buffer.byteLength(JSON.stringify(features)) - 2;
  while (features.length > 1) {
    featureBytes -= Buffer.byteLength(JSON.stringify(features.pop())) + 1;
    result.next_cursor = cursor(features.length);
    if (featureBytes + Buffer.byteLength(JSON.stringify({ ...result, features: [] })) <= maxBytes) return result;
  }
  throw new OversizedResponse();
}

export function registerQueryFeaturesTool(server: McpServer, publications: FeaturesPublication[], limits: FeaturesLimits,
  confirmation?: string) {
  server.registerTool(queryFeaturesTool, {
    description: 'Читать коллекцию GeoJSON с фильтрами. Для продолжения передайте только next_cursor как cursor.',
    annotations: { readOnlyHint: true },
    inputSchema: input,
    outputSchema: resultSchema,
  }, async (args, { mcpReq: { signal } }) => {
    const state = parseQuery(args);
    const params = state.query;
    const publication = publications.find(({ id }) => id === params.publication_id);
    if (!publication) throw new Error('Публикация не найдена');
    const filters = 'filters' in publication.protocol_metadata ? publication.protocol_metadata.filters ?? [] : [];
    for (const name of ['datetime', 'cql2_text', 'cql2_json'] as const) {
      if (params[name] !== undefined && !filters.includes(name)) {
        throw new Error(`Фильтр ${name} недоступен. Допустимые фильтры: ${filters.join(', ')}`);
      }
    }
    if (params.cql2_text && params.cql2_json) {
      throw new Error('Передайте только одну форму фильтра CQL2');
    }
    if (params.bbox) {
      const [west, south, east, north] = params.bbox;
      if (west < -180 || east > 180 || south < -90 || north > 90 || west > east || south > north) {
        throw new Error('bbox должен содержать границы запад, юг, восток, север в CRS84');
      }
    }
    const expiresAt = performance.now() + providerDeadlineMs;
    const deadline = AbortSignal.timeout(providerDeadlineMs);
    const timeoutMessage = 'timeout: Время чтения Features истекло. Повторите или сузьте запрос.';
    const readSignal = AbortSignal.any([signal, deadline]);
    const size = Math.min(params.limit ?? limits.default_items, limits.max_items);
    const body = params.cql2_json && JSON.stringify(params.cql2_json);
    let limit = size;
    for (;;) {
      const publicUrl = itemsUrl(publication, params, state.offset, limit);
      const { url, headers } = gatewayItemsRequest(publicUrl, publication, confirmation);
      try {
        if (body) headers.set('Content-Type', 'application/json');
        const page = await readPage(url,
          { headers, signal: readSignal, ...(body && { body, method: 'POST' }) }, limits.max_page_bytes);
        const result = boundedPage(page, state, size, limits.max_page_bytes);
        if (performance.now() >= expiresAt) throw new Error(timeoutMessage);
        return featuresResult(result);
      } catch (error) {
        if ((deadline.aborted || performance.now() >= expiresAt) && !(error instanceof FeaturesGatewayError)) {
          throw new Error(timeoutMessage);
        }
        if (error instanceof OversizedResponse) {
          if (limit === 1) {
            return featuresResult({ type: 'FeatureCollection', features: [], incomplete: true,
              message: 'Запись с данными продолжения превышает предел страницы. Прочитайте через шлюз или уточните bbox либо другой доступный фильтр.',
              ...(!body && publicUrl.href.length < 500 && { url: publicUrl.href }) });
          }
          limit = Math.max(1, Math.floor(limit / 2));
          continue;
        }
        if (error instanceof z.ZodError || error instanceof SyntaxError) throw new Error('Шлюз не вернул коллекцию GeoJSON');
        if (error instanceof TypeError) {
          const cause = error.cause as { code?: unknown } | undefined;
          const code = typeof cause?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(cause.code) ? ` (${cause.code})` : '';
          throw new Error(`Не удалось прочитать ответ шлюза${code}`);
        }
        throw error;
      }
    }
  });
}
