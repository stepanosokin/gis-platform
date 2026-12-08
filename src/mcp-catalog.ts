import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { publicationTools, type McpConfiguration } from './mcp-config.js';
import { describeDggs } from './mcp-dggs.js';

function accountChoices(registrationEnabled: boolean) {
  return registrationEnabled ? 'зарегистрироваться, войти или продолжить анонимно' : 'войти или продолжить анонимно';
}

function anonymousCatalogGuidance(registrationEnabled: boolean) {
  return 'Покажи публичный результат, включая пустой список. При первом анонимном просмотре в диалоге ' +
    `в том же ответе один раз предложи ${accountChoices(registrationEnabled)}. Объясни, что после входа ` +
    'могут быть доступны дополнительные публикации. Сведения о наличии конкретных закрытых публикаций остаются конфиденциальными. ' +
    'После выбора анонимного режима вернись к вопросу входа только по явной просьбе пользователя.';
}

function anonymousCatalogInvitation(registrationEnabled: boolean) {
  return 'При первом анонимном просмотре в диалоге добавь приглашение в этот же ответ после списка. ' +
    'После выбора анонимного режима повторяй его только по явной просьбе пользователя.\n\n' +
    `После входа могут быть доступны дополнительные публикации. Хотите ${accountChoices(registrationEnabled)}?`;
}

export function catalogInstructions(registrationEnabled: boolean) {
  return 'Поле sign_in_hint в результате list_publications означает, что каталог открыт анонимно. ' +
    anonymousCatalogGuidance(registrationEnabled);
}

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
  const root = new URL(url);
  root.pathname = root.pathname.replace(protocol === 'mvt' ? /\/[^/]+$/ : /\/collections\/[^/]+$/, '');
  return { id, title, protocol, provider, url, protocol_root: root.href };
}

function openApiUrl({ protocol, protocol_root }: ReturnType<typeof catalogEntry>) {
  // The legacy, unprefixed Martin route exposes TileJSON and tiles without protocol metadata.
  if (protocol === 'mvt' && new URL(protocol_root).pathname === '/mvt') return null;
  return `${protocol_root}/openapi?f=json`;
}

function toolResult(result: Record<string, unknown>, invitation?: string) {
  const content = [{ type: 'text' as const, text: JSON.stringify(result) }];
  if (invitation) content.push({ type: 'text', text: invitation });
  return { content, structuredContent: result };
}

function readCursor(cursor: string) {
  try {
    return cursorState.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch {
    throw new Error('Недействительный курсор каталога');
  }
}

export function registerCatalogTools(server: McpServer, publications: McpConfiguration['publications'],
  reading: Parameters<typeof publicationTools>[1], { confirmation, signInGuidance, catalogLoginGuidance, registrationUrl }: {
    confirmation?: string; signInGuidance?: string; catalogLoginGuidance?: string; registrationUrl?: string;
  }) {
  const registrationGuidance = registrationUrl
    ? `После выбора «Зарегистрироваться» предложи открыть ${registrationUrl} в браузере, создать учётную запись ` +
      'и подтвердить адрес электронной почты. Когда пользователь подтвердит завершение регистрации в текущем диалоге, ' +
      `если в браузере открыт сеанс другой учётной записи, предложи завершить его на странице ${new URL('/account/profile', registrationUrl).href}. ` +
      'Затем используй штатный вход для того же MCP-подключения. Пользователь входит в браузере под новой подтверждённой учётной записью. ' +
      'После входа повтори исходный запрос с теми же параметрами.'
    : '';
  const signInHint = signInGuidance ? {
    sign_in_hint: [`Каталог открыт анонимно. ${anonymousCatalogGuidance(!!registrationUrl)}`,
      registrationGuidance, signInGuidance].filter(Boolean).join('\n\n'),
  } : {};
  const invitation = signInGuidance
    ? [anonymousCatalogInvitation(!!registrationUrl),
      catalogLoginGuidance && `При первом анонимном просмотре добавь эту подсказку к приглашению. ${catalogLoginGuidance}`,
      'После выбора пользователя используй указания из sign_in_hint.'].filter(Boolean).join('\n\n')
    : undefined;
  server.registerTool('list_publications', {
    description: 'Найти доступные публикации по названию, протоколу, экземпляру или инструменту MCP. ' +
      'Если результат содержит sign_in_hint, при первом анонимном просмотре в диалоге покажи приглашение ' +
      'вместе со списком, в том числе пустым. После выбора анонимного режима предлагай вход только по явной просьбе.',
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
    const protocolRoots = new Map<string, string | null>();
    let nextCursor: string | undefined;
    for (const publication of publications) {
      if (publication.id <= state.after ||
          (title !== undefined && !publication.title.toLowerCase().includes(title)) ||
          (protocol !== undefined && publication.protocol !== protocol) ||
          (provider !== undefined && publication.provider !== provider) ||
          (operation !== undefined && !toolsFor(publication, reading).includes(operation))) continue;
      if (page.length === limit) {
        nextCursor = Buffer.from(JSON.stringify({ after: page[limit - 1]!.id, filters: state.filters }))
          .toString('base64url');
        break;
      }
      const entry = catalogEntry(publication);
      page.push(entry);
      if (!protocolRoots.has(entry.protocol_root)) protocolRoots.set(entry.protocol_root, openApiUrl(entry));
    }
    return toolResult({
      ...signInHint,
      publications: page,
      protocol_roots: Array.from(protocolRoots, ([protocol_root, openapi_url]) => ({ protocol_root, openapi_url })),
      ...(nextCursor && { next_cursor: nextCursor }),
    }, invitation);
  });
  server.registerTool('describe_publication', {
    description: 'Получить описание, метаданные протокола и имена применимых инструментов MCP.',
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ publication_id: z.string().min(1) }),
  }, async ({ publication_id }, { mcpReq: { signal } }) => {
    const publication = publications.find(({ id }) => id === publication_id);
    if (!publication) throw new Error('Публикация не найдена');
    const entry = catalogEntry(publication);
    return toolResult({
      ...entry, description: publication.description, openapi_url: openApiUrl(entry),
      protocol_metadata: publication.protocol === 'dggs' && reading.dggsRead
        ? await describeDggs(publication, signal, confirmation) : publication.protocol_metadata,
      tools: toolsFor(publication, reading),
    });
  });
}
