import { fromJsonSchema, type McpServer } from '@modelcontextprotocol/server';
import { adapterSchemaValidator, operationInputSchema } from './mcp-adapter-contract.js';
import { publicationOperationPath } from './mcp-config.js';
import { publicationRequest, readPublicationJson, readWithinDeadline, type McpPublication } from './mcp-publication-read.js';

export function adapterOperations(publications: McpPublication[]) {
  const entries = publications.flatMap((publication) => (publication.operations ?? []).map((operation) => ({ publication, operation })));
  return Map.groupBy(entries, ({ operation }) => operation.name);
}

export function registerAdapterTools(server: McpServer, publications: McpPublication[], confirmation?: string) {
  for (const [name, entries] of adapterOperations(publications)) {
    const { operation: contract } = entries[0]!;
    server.registerTool(name, {
      description: contract.description, annotations: { readOnlyHint: true },
      inputSchema: fromJsonSchema<{ publication_id: string } & Record<string, unknown>>(
        operationInputSchema(contract), adapterSchemaValidator),
      outputSchema: fromJsonSchema(contract.output_schema, adapterSchemaValidator),
    }, (args, { mcpReq: { signal } }) => {
      const entry = entries.find(({ publication }) => publication.id === args.publication_id);
      if (!entry) throw new Error('Публикация не найдена');
      const { publication, operation } = entry;
      const url = new URL(publication.url);
      url.pathname = publicationOperationPath(publication.url, operation);
      url.searchParams.set('f', 'json');
      for (const key of operation.query ?? []) {
        const value = args[key];
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (key === 'limit' ? 1 : 0) ||
            value > (key === 'limit' ? 10_000 : 2_147_483_647)) throw new Error(`Недопустимый параметр ${key}`);
        url.searchParams.set(key, String(value));
      }
      return readWithinDeadline(signal, name, async (deadline) => {
        const response = await publicationRequest(publication, confirmation, deadline, name)(url);
        const value = await readPublicationJson(response, name);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Шлюз не вернул объект JSON');
        return { structuredContent: value as Record<string, unknown>, content: [{ type: 'text', text: JSON.stringify(value) }] };
      });
    });
  }
}
