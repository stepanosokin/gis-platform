import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { getFeatureTool, mcpReadPort, type McpConfiguration } from './mcp-config.js';
import { mcpIdentityHeader } from './mcp-auth-contract.js';

// Node 24 preserves the source of JSON primitives. Keep exact numeric tokens on the MCP wire.
const exactJson = JSON as unknown as {
  parse(text: string, reviver: (key: string, value: unknown, context?: { source?: string }) => unknown): unknown;
  rawJSON(source: string): object;
  isRawJSON(value: unknown): boolean;
};
const rawNumber = z.unknown().refine(exactJson.isRawJSON).meta({ type: 'number' });
const maxFeatureBytes = 32 * 1024 * 1024;

const feature = z.looseObject({
  type: z.literal('Feature'),
  id: z.union([z.string(), z.number(), rawNumber]),
  geometry: z.record(z.string(), z.unknown()).nullable(),
  properties: z.record(z.string(), z.unknown()).nullable(),
});

async function featureText(response: Response, publicUrl: URL) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Шлюз не вернул объект GeoJSON');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    bytes += chunk.value.byteLength;
    if (bytes > maxFeatureBytes) {
      await reader.cancel();
      throw new Error(`Объект больше 32 МиБ. Полный объект доступен через шлюз: ${publicUrl.href}`);
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}

export function registerFeaturesTool(server: McpServer, publications: McpConfiguration['publications'], confirmation?: string) {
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

    const collection = new URL(publication.url);
    const path = `${collection.pathname}/items/${encodeURIComponent(feature_id)}?f=json`;
    const url = new URL(path, `http://caddy:${mcpReadPort}`);
    const timeout = AbortSignal.timeout(30_000);
    try {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, timeout]),
        headers: publication.access !== 'public' && confirmation ? { [mcpIdentityHeader]: confirmation } : undefined });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403) throw new Error('Публикация не найдена');
        if (response.status === 404) throw new Error('Объект не найден');
        throw new Error(`Шлюз вернул HTTP ${response.status} при чтении объекта`);
      }
      const text = await featureText(response, new URL(path, collection));
      const result = feature.parse(exactJson.parse(text, (_key, value, context) => {
        if (typeof value === 'number' && context?.source && String(value) !== context.source) {
          return exactJson.rawJSON(context.source);
        }
        return value;
      }));
      return { content: [{ type: 'text', text }], structuredContent: result };
    } catch (error) {
      if (timeout.aborted) throw new Error('Время чтения объекта истекло. Повторите запрос.');
      if (error instanceof TypeError) throw new Error('Не удалось прочитать ответ шлюза');
      if (error instanceof z.ZodError || error instanceof SyntaxError) {
        throw new Error('Шлюз не вернул объект GeoJSON');
      }
      throw error;
    }
  });
}
