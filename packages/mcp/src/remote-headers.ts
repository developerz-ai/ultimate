// The headers a tool call owes a modern HTTP server for its annotated parameters (`x-mcp-header`,
// MCP 2026-07-28 "Custom Headers from Tool Parameters"): which annotations a schema states and
// whether they are legal, and the `Mcp-Param-*` values of one call's arguments. A server that reads
// the body MUST refuse a call that leaves one out, so a client that ignores them cannot call the tool.

import { isJsonObject } from '@ultimat3/core';
import { encodeHeader } from './remote-wire';

const ANNOTATION = 'x-mcp-header';
/** RFC 9110 `token`: a header's name, and nothing that could end the line it is written on. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/**
 * Deeper than any real schema; the schema is a remote's, so the walk is bounded. What lies past it
 * is not read, and the tool stays: a header left out there is the server's to refuse, by name.
 */
const MAX_DEPTH = 64;

export interface ParamHeader {
  /** As annotated: the header is `Mcp-Param-{name}`. */
  readonly name: string;
  /** The `properties` keys from the root to the parameter. */
  readonly path: readonly string[];
}

/** Every annotated parameter of `schema`, or why its annotations make the tool unusable. */
export function paramHeadersOf(
  schema: unknown,
): { readonly headers: readonly ParamHeader[] } | { readonly invalid: string } {
  const headers: ParamHeader[] = [];
  /** Lowercase, as headers compare: a set, for a remote may annotate thousands of parameters. */
  const taken = new Set<string>();
  let invalid: string | undefined;
  /** `path` is `undefined` once the walk left the chain of `properties` a value can be read by. */
  const walk = (node: unknown, path: readonly string[] | undefined, depth: number): void => {
    if (invalid !== undefined || depth > MAX_DEPTH) return;
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry, undefined, depth + 1);
      return;
    }
    if (!isJsonObject(node)) return;
    if (Object.hasOwn(node, ANNOTATION)) {
      invalid = defectOf(node, path, taken);
      if (invalid !== undefined || path === undefined) return;
      const name = String(node[ANNOTATION]);
      taken.add(name.toLowerCase());
      headers.push({ name, path });
    }
    for (const [keyword, value] of Object.entries(node)) {
      if (NAMED_SCHEMAS.has(keyword) && isJsonObject(value)) {
        for (const [key, inner] of Object.entries(value)) {
          const reached =
            keyword === 'properties' && path !== undefined ? [...path, key] : undefined;
          walk(inner, reached, depth + 1);
        }
      } else if (SCHEMAS.has(keyword)) walk(value, undefined, depth + 1);
    }
  };
  walk(schema, [], 0);
  return invalid === undefined ? { headers } : { invalid };
}

/**
 * Keywords holding schemas by NAME: their keys are the author's, never keywords. `dependencies` is
 * the older spelling of two, and the half of it that lists names is no schema: `walk` passes it by.
 */
const NAMED_SCHEMAS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
  '$defs',
  'definitions',
]);

/**
 * Keywords holding a schema or a list of them. The rest hold DATA (`default`, `enum`,
 * `dependentRequired`, a vendor's own), where a key spelled like the annotation is not one.
 */
const SCHEMAS: ReadonlySet<string> = new Set([
  'items',
  'prefixItems',
  'additionalItems',
  'unevaluatedItems',
  'contains',
  'additionalProperties',
  'unevaluatedProperties',
  'propertyNames',
  'contentSchema',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
]);

const MIRRORED: ReadonlySet<unknown> = new Set(['string', 'integer', 'boolean', 'null']);

function defectOf(
  node: Record<string, unknown>,
  path: readonly string[] | undefined,
  taken: ReadonlySet<string>,
): string | undefined {
  const name = node[ANNOTATION];
  if (typeof name !== 'string' || !TOKEN.test(name)) return 'an x-mcp-header is not a header name';
  if (path === undefined || path.length === 0) {
    return `x-mcp-header "${name}" is on a schema no argument path reaches`;
  }
  const types = Array.isArray(node['type']) ? node['type'] : [node['type']];
  if (types.some((type) => type !== undefined && !MIRRORED.has(type))) {
    return `x-mcp-header "${name}" is on a parameter that is not a string, an integer or a boolean`;
  }
  return taken.has(name.toLowerCase())
    ? `x-mcp-header "${name}" names one header twice`
    : undefined;
}

/** The headers of one call: a parameter that was not sent, or is `null`, sends none. */
export function paramHeaderValues(
  headers: readonly ParamHeader[],
  args: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const { name, path } of headers) {
    let value: unknown = args;
    for (const key of path) {
      value = isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
    }
    const text = headerText(value);
    if (text !== undefined) values[`mcp-param-${name.toLowerCase()}`] = encodeHeader(text);
  }
  return values;
}

function headerText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return String(value);
  // Anything else is a value the server's own schema refuses; it is not this client's to spell.
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : undefined;
}
