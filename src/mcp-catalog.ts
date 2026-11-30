import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { publicationTools, type McpConfiguration } from './mcp-config.js';
import { describeDggs } from './mcp-dggs.js';

function toolsFor(publication: McpConfiguration['publications'][number], reading: Parameters<typeof publicationTools>[1]) {
  return [...publicationTools(publication.protocol, reading), ...(publication.operations ?? []).map(({ name }) => name)];
}

const filters = z.strictObject({
  query: z.string().describe('Подстрока в названии, без учёта регистра').optional(),
  protocol: z.enum(['features', 'maps', 'mvt', 'tiles', 'dggs']).optional(),
  provider: z.string().describe('ID экземпляра сервис-провайдера').optional(),
  operation: z.string().describe('Имя применимого инструмента MCP').optional(),
  limit: z.number().int().min(1).max(100).describe('Размер страницы, по умолчанию 20').optional(),
});

const cursorState = z.strictObject({ after: z.string().min(1), filters });

function catalogEntry({ id, title, protocol, provider, url }: McpConfiguration['publications'][number]) {
  return { id, title, protocol, provider, url };
}

function toolResult(result: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
}

function readCursor(cursor: string) {
  try {
    return cursorState.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch {
    throw new Error('Недействительный курсор каталога');
  }
}

export function registerCatalogTools(server: McpServer, publications: McpConfiguration['publications'],
  reading: Parameters<typeof publicationTools>[1], confirmation?: string) {
  server.registerTool('list_publications', {
    description: 'Найти доступные публикации по названию, протоколу, экземпляру или инструменту MCP.',
    annotations: { readOnlyHint: true },
    inputSchema: filters.extend({
      cursor: z.string().min(1).regex(/^[A-Za-z0-9_-]+$/)
        .describe('next_cursor предыдущей страницы. Передавайте без других аргументов.').optional(),
    }),
  }, ({ cursor, ...requestedFilters }) => {
    if (cursor && Object.keys(requestedFilters).length) {
      throw new Error('Передавайте курсор без фильтров и размера страницы');
    }
    const state = cursor ? readCursor(cursor) : { after: '', filters: requestedFilters };
    const { query, protocol, provider, operation, limit = 20 } = state.filters;
    const title = query?.toLowerCase();
    const page: ReturnType<typeof catalogEntry>[] = [];
    for (const publication of publications) {
      if (publication.id <= state.after ||
          (title !== undefined && !publication.title.toLowerCase().includes(title)) ||
          (protocol !== undefined && publication.protocol !== protocol) ||
          (provider !== undefined && publication.provider !== provider) ||
          (operation !== undefined && !toolsFor(publication, reading).includes(operation))) continue;
      if (page.length === limit) {
        const next_cursor = Buffer.from(JSON.stringify({ after: page[limit - 1]!.id, filters: state.filters }))
          .toString('base64url');
        return toolResult({ publications: page, next_cursor });
      }
      page.push(catalogEntry(publication));
    }
    return toolResult({ publications: page });
  });
  server.registerTool('describe_publication', {
    description: 'Получить описание, метаданные протокола и имена применимых инструментов MCP.',
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ publication_id: z.string().min(1) }),
  }, async ({ publication_id }, { mcpReq: { signal } }) => {
    const publication = publications.find(({ id }) => id === publication_id);
    if (!publication) throw new Error('Публикация не найдена');
    return toolResult({
      ...catalogEntry(publication), description: publication.description,
      protocol_metadata: publication.protocol === 'dggs' && reading.dggsRead
        ? await describeDggs(publication, signal, confirmation) : publication.protocol_metadata,
      tools: toolsFor(publication, reading),
    });
  });
}
