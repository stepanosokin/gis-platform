import { mcpIdentityHeader } from './mcp-auth-contract.js';
import { mcpReadPort, type McpConfiguration } from './mcp-config.js';

const metadataBytes = 1024 * 1024;
const deadlineMs = 30_000;
export type McpPublication = McpConfiguration['publications'][number];

export class PublicationSizeError extends Error {}

export async function readPublicationJson(response: Response, protocol: string, maxBytes = metadataBytes) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`Шлюз не вернул метаданные ${protocol}`);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    bytes += chunk.value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new PublicationSizeError(`Ответ ${protocol} превышает ${maxBytes / (1024 * 1024)} МиБ`);
    }
    chunks.push(chunk.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
  } catch {
    throw new Error(`Шлюз вернул некорректный JSON ${protocol}`);
  }
}

export function publicationRequest(publication: McpPublication, confirmation: string | undefined, signal: AbortSignal, protocol: string) {
  return async (url: URL, accept = 'application/json') => {
    const internal = new URL(`http://caddy:${mcpReadPort}`);
    internal.pathname = url.pathname;
    internal.search = url.search;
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
  const timeout = AbortSignal.timeout(deadlineMs);
  const started = performance.now();
  try {
    const result = await read(AbortSignal.any([signal, timeout]));
    if (performance.now() - started > deadlineMs) throw new Error(`Время чтения ${protocol} истекло. Повторите запрос.`);
    return result;
  } catch (error) {
    if (timeout.aborted) throw new Error(`Время чтения ${protocol} истекло. Повторите запрос.`);
    throw error;
  }
}
