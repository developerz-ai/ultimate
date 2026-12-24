// Single responsibility: a form body's fields coerced toward a schema, as a query string's text is
// (`coerceQuery`); a multipart file passes through. A native form posts flat names, so a field path
// (`route.mode`) fills the nested object the schema declares, and it posts an empty box as `name=`,
// so a blank a member cannot take is no value rather than the text `''`.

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

/**
 * Whether an empty box is itself an answer to `node`: the `''` a `t.string.min(0)` admits, or the
 * `false` a boolean reads it as. A blank that is one stays; only a blank nothing can read is "no
 * value". Read off the node, as `coerceQuery` is — a refinement still judges what is left.
 */
function takesBlank(node: SchemaNode): boolean {
  switch (node.kind) {
    case 'string':
      return (
        (node.minLength ?? 0) === 0 &&
        node.format === undefined &&
        (node.pattern === undefined || new RegExp(node.pattern, node.patternFlags).test(''))
      );
    case 'enum':
      return (node.values ?? []).includes('');
    case 'literal':
      return node.literal === '' || node.literal === false;
    case 'union':
      return (node.anyOf ?? []).some(takesBlank);
    case 'array':
      return node.items === undefined || takesBlank(node.items);
    case 'boolean':
    case 'json':
    case 'unknown':
      return true;
    default:
      return false;
  }
}

/**
 * Whether every box posted under this member was left empty, a group's (`address.street`, …)
 * included. A name the group does not declare is not blank: validation has to see it to refuse it.
 */
function leftBlank(node: SchemaNode, value: unknown): boolean {
  if (isText(value)) return [value].flat().every((text) => text === '') && !takesBlank(node);
  if (node.kind !== 'object' || typeof value !== 'object' || value === null) return false;
  const properties = node.properties ?? {};
  return Object.entries(folded(node, value as Record<string, unknown>).out).every(
    ([key, inner]) => {
      const child = Object.hasOwn(properties, key) ? properties[key] : undefined;
      return child !== undefined && leftBlank(child, inner);
    },
  );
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
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    if (!Object.hasOwn(out, key) || !leftBlank(child, out[key])) continue;
    // `null` before absent: the box WAS on the form and is empty, so clearing it clears the value,
    // where absent would leave the old one standing behind an empty box. A required member that
    // takes neither keeps its `''`, for validation to refuse against its own name.
    if (child.nullable === true) coerced[key] = null;
    else if (child.optional === true || child.hasDefault === true) delete coerced[key];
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
