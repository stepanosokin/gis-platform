import { mcpIdentityHeader } from './mcp-auth-contract.js';
import { mcpReadPort, type McpConfiguration } from './mcp-config.js';

const maxMetadataBytes = 1024 * 1024;
export type TilePublication = McpConfiguration['publications'][number];

export function tileResult(value: Record<string, unknown>) {
  return { structuredContent: value, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

export async function metadata(response: Response, protocol: string) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`Шлюз не вернул метаданные ${protocol}`);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    bytes += chunk.value.byteLength;
    if (bytes > maxMetadataBytes) {
      await reader.cancel();
      throw new Error(`Метаданные ${protocol} превышают 1 МиБ`);
    }
    chunks.push(chunk.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
  } catch {
    throw new Error(`Шлюз вернул некорректные метаданные ${protocol}`);
  }
}

export function tileRequest(publication: TilePublication, confirmation: string | undefined, signal: AbortSignal, protocol: string) {
  return async (url: URL, accept = 'application/json') => {
    const internal = new URL(url.pathname + url.search, `http://caddy:${mcpReadPort}`);
    const headers = { Accept: accept,
      ...(publication.access !== 'public' && confirmation && { [mcpIdentityHeader]: confirmation }) };
    const response = await fetch(internal, { headers, signal, redirect: 'error' });
    if (response.ok) return response;
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      throw new Error('Публикация не найдена');
    }
    throw new Error(`Шлюз вернул HTTP ${response.status} при чтении ${protocol}`);
  };
}

export async function readWithinDeadline<T>(signal: AbortSignal, protocol: string, read: (signal: AbortSignal) => Promise<T>) {
  const timeout = AbortSignal.timeout(30_000);
  try {
    return await read(AbortSignal.any([signal, timeout]));
  } catch (error) {
    if (timeout.aborted) throw new Error(`Время чтения ${protocol} истекло. Повторите запрос.`);
    throw error;
  }
}

export async function checkTile(response: Response, allowed: ReadonlySet<string>, emptyType?: string) {
  const media_type = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim();
  if (response.status === 204) return { empty: true, media_type: media_type && allowed.has(media_type) ? media_type : emptyType ?? null };
  if (response.status !== 200 || !media_type || !allowed.has(media_type) || !response.body) {
    await response.body?.cancel();
    throw new Error('Шлюз не вернул тайл поддерживаемого формата');
  }
  const reader = response.body.getReader();
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      if (chunk.value.byteLength) return { empty: false, media_type };
    }
  } finally {
    await reader.cancel();
  }
  throw new Error('Шлюз вернул пустой ответ с кодом HTTP 200 вместо тайла');
}
