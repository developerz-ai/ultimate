// Single responsibility: a form body's fields coerced toward a schema. A form is text on the wire,
// as a query string is, so its fields take the query's coercion (`coerceQuery`): `ok=true` reaches
// `t.boolean` as `true`, a repeated scalar keeps its last value, one item fills a list. A multipart
// file is not text and passes through as sent. A native form posts flat names only, so a
// field-path name (`route.mode`) fills the nested object the schema declares (`route`).

import type { SchemaNode } from '@ultimat3/schema';
import { coerceQuery, tryIntrospect } from '@ultimat3/schema';

const isText = (value: unknown): value is string | readonly string[] =>
  typeof value === 'string' ||
  (Array.isArray(value) && value.every((item: unknown) => typeof item === 'string'));

/** Null prototypes for `collectFields`' reason (`request.ts`): the keys are the caller's. */
const record = (): Record<string, unknown> => Object.create(null) as Record<string, unknown>;

/**
 * Each `key.rest` name gathered under `key` (as `rest`), where the schema declares `key` an object
 * the form did not send whole; `coerceObject` folds the next level, so every depth is reached.
 * Each gathered name leaves the flat record; a dotted name no object property claims stays as
 * sent, for validation to judge.
 */
function folded(node: SchemaNode | undefined, fields: Record<string, unknown>) {
  const out = Object.assign(record(), fields);
  const nested: [string, SchemaNode][] = [];
  for (const [key, child] of Object.entries(node?.properties ?? {})) {
    if (child.kind !== 'object' || Object.hasOwn(fields, key)) continue;
    const prefix = `${key}.`;
    const inner = record();
    for (const [name, value] of Object.entries(fields)) {
      if (!name.startsWith(prefix)) continue;
      inner[name.slice(prefix.length)] = value;
      delete out[name];
    }
    if (Object.keys(inner).length === 0) continue;
    // Flat still (`proxy.port`): `coerceObject` folds the next level against `child`.
    out[key] = inner;
    nested.push([key, child]);
  }
  return { out, nested };
}

/** An object's fields coerced as a query's are, each folded object toward its own node. */
function coerceObject(node: SchemaNode, fields: Record<string, unknown>): Record<string, unknown> {
  const { out, nested } = folded(node, fields);
  const text: Record<string, string | readonly string[]> = Object.create(null);
  for (const [key, value] of Object.entries(out)) if (isText(value)) text[key] = value;
  // `{ node }`: the shape `nodeOf` reads, so a nested node is coerced as a whole schema is.
  const coerced = Object.assign(record(), out, coerceQuery({ node }, text));
  for (const [key, child] of nested) {
    coerced[key] = coerceObject(child, out[key] as Record<string, unknown>);
  }
  return coerced;
}

/** The parsed form `fields`, its text coerced toward `schema`; anything else returned as is. */
export const coerceFormFields = (schema: unknown, fields: unknown): unknown => {
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return fields;
  const source = Object.assign(record(), fields);
  const node = tryIntrospect(schema);
  return node === undefined ? source : coerceObject(node, source);
};
