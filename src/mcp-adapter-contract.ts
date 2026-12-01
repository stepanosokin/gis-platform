import { Ajv, type ValidateFunction } from 'ajv';
import type { JsonSchemaType, jsonSchemaValidator } from '@modelcontextprotocol/server';
import type { Provider, Publication } from './config.js';
import { webMapTemplateTool } from './web-map-contract.js';

export interface McpAdapterOperation {
  name: string;
  description: string;
  protocol: Publication['protocol'];
  read: 'collection' | 'features_items' | 'publication_get';
  path?: string;
  query?: ('limit' | 'offset')[];
  input_schema: JsonSchemaType;
  output_schema: JsonSchemaType;
}

export interface McpAdapter {
  id: string;
  version: number;
  operations: McpAdapterOperation[];
}

const reserved = new Set(['list_publications', 'describe_publication', 'get_feature', 'query_features', 'get_map',
  'describe_tileset', 'get_tile', 'get_tilejson', 'get_xyz_tile', 'get_zone_info', 'query_zones', 'get_zone_data',
  webMapTemplateTool]);

export function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, canonicalValue(item)]));
  }
  return value;
}

const schemas = new Ajv({ strict: true, validateFormats: false, ownProperties: true, addUsedSchema: false });
const compiled = new WeakMap<JsonSchemaType, ValidateFunction>();
const inputs = new WeakMap<McpAdapterOperation, JsonSchemaType>();

export const adapterSchemaValidator: jsonSchemaValidator = {
  getValidator<T>(schema: JsonSchemaType) {
    let validate = compiled.get(schema);
    if (!validate) {
      validate = schemas.compile(schema);
      schemas.removeSchema(schema);
      compiled.set(schema, validate);
    }
    return (value) => validate(value) ? { valid: true, data: value as T, errorMessage: undefined }
      : { valid: false, data: undefined, errorMessage: schemas.errorsText(validate.errors) };
  },
};

const schemaLists = new Set(['allOf', 'anyOf', 'oneOf', 'items']);
const schemaChildren = new Set(['additionalItems', 'additionalProperties', 'contains', 'if', 'then', 'else', 'not', 'propertyNames']);
const schemaDictionaries = new Set(['properties', 'definitions', 'dependencies']);

function inspectSchema(value: unknown, level = 0) {
  if (level > 16) throw new Error('The operation schema is nested too deeply.');
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (key.startsWith('$') || key === 'pattern' || key === 'patternProperties' || key === 'format' || key === '__proto__') {
      throw new Error(`Unsupported operation schema keyword '${key}'.`);
    }
    if (schemaDictionaries.has(key) && nested && typeof nested === 'object') {
      for (const schema of Object.values(nested)) inspectSchema(schema, level + 1);
    } else if (schemaLists.has(key) && Array.isArray(nested)) {
      for (const schema of nested) inspectSchema(schema, level + 1);
    } else if (schemaChildren.has(key) || key === 'items') {
      inspectSchema(nested, level + 1);
    }
  }
}

export function operationInputSchema(operation: McpAdapterOperation): JsonSchemaType {
  const existing = inputs.get(operation);
  if (existing) return existing;
  const schema: JsonSchemaType = { ...operation.input_schema, additionalProperties: false,
    properties: { publication_id: { type: 'string', minLength: 1 }, ...operation.input_schema.properties },
    required: ['publication_id', ...operation.input_schema.required ?? []] };
  inputs.set(operation, schema);
  return schema;
}

export function validateMcpAdapters(providers: [string, Provider][]) {
  const names = new Map<string, { adapter: string; contract: string }>();
  for (const [providerId, provider] of providers) {
    const adapter = provider.mcp_adapter;
    if (!adapter) continue;
    const label = `${adapter.id}@${adapter.version} (${providerId})`;
    const protocols = provider.api?.protocols ?? (provider.api?.protocol ? [provider.api.protocol] : ['features', 'maps', 'tiles']);
    const ownNames = new Set<string>();
    for (const operation of adapter.operations) {
      const { name, input_schema: input, output_schema: output } = operation;
      if (reserved.has(name) || Object.hasOwn(Object.prototype, name)) {
        throw new Error(`MCP tool '${name}' conflicts between the built-in adapter and '${label}'.`);
      }
      if (ownNames.has(name)) throw new Error(`MCP tool '${name}' is duplicated in '${label}'.`);
      ownNames.add(name);
      if (!protocols.includes(operation.protocol) || (operation.read === 'features_items' && operation.protocol !== 'features') ||
          (operation.query?.length && (operation.read === 'collection' || operation.protocol !== 'features')) ||
          (operation.read === 'publication_get' ? !provider.image || !operation.path : operation.path !== undefined)) {
        throw new Error(`MCP tool '${name}' in '${label}' uses an unsupported publication route.`);
      }
      try {
        for (const schema of [input, output]) {
          inspectSchema(schema);
          if (schema.type !== 'object' || JSON.stringify(schema).length > 16_384) throw new Error('Expected a bounded object schema.');
        }
        if (Object.hasOwn(input.properties ?? {}, 'publication_id') || input.required?.includes('publication_id')) {
          throw new Error('publication_id is supplied by GIS Platform.');
        }
        for (const key of operation.query ?? []) {
          const parameter = input.properties?.[key];
          if (typeof parameter !== 'object' || parameter.type !== 'integer') {
            throw new Error(`Query parameter '${key}' requires an integer schema.`);
          }
        }
        adapterSchemaValidator.getValidator(input);
        adapterSchemaValidator.getValidator(operationInputSchema(operation));
        adapterSchemaValidator.getValidator(output);
      } catch (error) {
        throw new Error(`Invalid schema for MCP tool '${name}' in '${label}': ${(error as Error).message}`);
      }
      const contract = JSON.stringify(canonicalValue({ description: operation.description, input, output }));
      const existing = names.get(name);
      if (existing && existing.contract !== contract) {
        throw new Error(`MCP tool '${name}' conflicts between adapters '${existing.adapter}' and '${label}'.`);
      }
      names.set(name, { adapter: label, contract });
    }
  }
}
