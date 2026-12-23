// What an action answers an agent with, its ROWS cut by the entity each belongs to. Which entity
// that is: the one the action's `output` schema names there; else the one whose columns the object
// carries; else the action's own, for an object holding its key. What a cut is: `row-projection.ts`.

import { REDACTED } from '@ultimat3/core';
import { ENTITY_BRAND, type RecordProjection } from '@ultimat3/entity';
import { isSchemaNode, nodeOf, type SchemaNode } from '@ultimat3/schema';
import { adminColumnsOf } from './entity-columns';
import type { AdminResource } from './resource';
import { maskedFieldsOf } from './row-projection';

export interface AnswerSource {
  /** Every resource of the admin: `sensitive` and `hidden` are declared nowhere else. */
  readonly resources: readonly AdminResource[];
  /** The resource the action belongs to. Absent for a global one. */
  readonly own?: AdminResource | undefined;
  /** The action's declared answer (`AdminAction.output`). */
  readonly output?: unknown;
}

/** One entity as this file reads it: what a row of it carries, and what of that is not shown. */
interface Shape {
  readonly key: string | null;
  /** The columns a stored row enumerates: all but the sealed ones. */
  readonly columns: ReadonlySet<string>;
  readonly masked: ReadonlySet<string>;
  /** The masked ones that are marked rather than left out. */
  readonly marked: ReadonlySet<string>;
}

/** Per resource, which is built once and never changes: `$describe()` is not run per call. */
const SHAPES = new WeakMap<AdminResource, Shape>();

function shapeOf(resource: AdminResource): Shape {
  const known = SHAPES.get(resource);
  if (known !== undefined) return known;
  const shape: Shape = {
    key: resource.idField,
    columns: new Set(adminColumnsOf(resource.entity).map((column) => column.name)),
    masked: maskedFieldsOf(resource),
    marked: new Set(resource.fields.filter((field) => field.sensitive).map((field) => field.name)),
  };
  SHAPES.set(resource, shape);
  return shape;
}

const has = (shape: Shape, name: string): boolean =>
  shape.columns.has(name) || shape.masked.has(name);

/**
 * The entities an undeclared object may be a row of. Carrying exactly one entity's columns is being
 * its row. With more beside them, it is a row of the largest entity it carries — not of a small one
 * whose two columns every row has. The action's own entity is added whenever the object holds its
 * key and nothing rules it out, because a part of its row is what a handler most often answers with.
 * More than one is an open question, and `verdictOn` answers it with the stricter cut.
 */
function rowsLike(
  shapes: readonly Shape[],
  own: Shape | undefined,
  names: readonly string[],
): readonly Shape[] {
  const held = new Set(names);
  const carried = shapes.filter((shape) => [...shape.columns].every((name) => held.has(name)));
  const exact = carried.filter((shape) => names.every((name) => has(shape, name)));
  const within = (small: Shape, large: Shape): boolean =>
    small.columns.size < large.columns.size &&
    [...small.columns].every((name) => large.columns.has(name));
  const found =
    exact.length > 0
      ? exact
      : carried.filter((shape) => !carried.some((other) => within(shape, other)));
  if (own?.key === undefined || own.key === null || !held.has(own.key) || found.includes(own)) {
    return found;
  }
  const another = exact.length > 0 && !names.every((name) => has(own, name));
  return another ? found : [...found, own];
}

/** Left out if any entity the object may be a row of hides it, marked if any marks it. */
function verdictOn(rows: readonly Shape[], name: string): 'keep' | 'mark' | 'drop' {
  let verdict: 'keep' | 'mark' = 'keep';
  for (const shape of rows) {
    // The key is the row's address: every tool takes it.
    if (name === shape.key || !shape.masked.has(name)) continue;
    if (!shape.marked.has(name)) return 'drop';
    verdict = 'mark';
  }
  return verdict;
}

const brandOf = (node: SchemaNode): RecordProjection | undefined =>
  Object.hasOwn(node, ENTITY_BRAND)
    ? (node as { readonly [ENTITY_BRAND]?: RecordProjection })[ENTITY_BRAND]
    : undefined;

/** A declared position as the shapes it may take: a union is its arms, anything else is itself. */
const arms = (node: SchemaNode | undefined): readonly SchemaNode[] =>
  node === undefined ? [] : node.kind === 'union' ? (node.anyOf ?? []).flatMap(arms) : [node];

/**
 * The entities `output` says this object is a row of. Taken at its word where it says one thing; of
 * a union's arms, those whose every column the object carries — a schema cannot say which arm it is.
 */
const declaredRows = (
  nodes: readonly SchemaNode[],
  names: readonly string[],
): readonly RecordProjection[] =>
  nodes.flatMap((node) => {
    const projection = brandOf(node);
    if (projection === undefined) return [];
    const columns = Object.keys(projection.schema.properties ?? {});
    return nodes.length === 1 || columns.every((name) => names.includes(name)) ? [projection] : [];
  });

/** Objects whose content is not their own properties: left as they are, as JSON leaves them. */
const opaque = (value: object): boolean =>
  value instanceof Map ||
  value instanceof Set ||
  value instanceof ArrayBuffer ||
  ArrayBuffer.isView(value);

/** What JSON would write for an object that says so itself — a `Date`, a `URL`, a decimal. */
const saidByJson = (value: object): unknown =>
  'toJSON' in value && typeof value.toJSON === 'function' ? value.toJSON() : undefined;

/**
 * One property of a copy. Never `out[name] = value`: a stored JSON value may hold a key named
 * `__proto__`, and assigning that one replaces the copy's prototype and loses the property.
 */
const put = (out: Record<string, unknown>, name: string, value: unknown): void => {
  Object.defineProperty(out, name, { value, enumerable: true, writable: true, configurable: true });
};

/**
 * The answer with every row in it cut, at any depth. What the handler computed beside its rows — a
 * count, a link, an object that carries no entity's columns — is the app's to answer with.
 */
export function shownAnswer(answer: unknown, source: AnswerSource): unknown {
  const shapes = source.resources.map(shapeOf);
  const own = source.own === undefined ? undefined : shapeOf(source.own);
  const named = new Map(source.resources.map((resource) => [resource.name, shapeOf(resource)]));
  const root = nodeOf(source.output) ?? (isSchemaNode(source.output) ? source.output : undefined);
  // An answer of a thousand like rows asks once which entity they are.
  const asked = new Map<string, readonly Shape[]>();
  // The objects being walked now, each with its copy: an answer that holds itself ends here.
  const open = new Map<object, unknown>();

  const shapeNamed = (projection: RecordProjection): Shape =>
    named.get(projection.type) ?? {
      // No resource, so no word of the admin's about it: only what the entity itself seals.
      key: null,
      columns: new Set(),
      masked: new Set(projection.sealed),
      marked: new Set(),
    };

  const rowsAt = (nodes: readonly SchemaNode[], names: readonly string[]): readonly Shape[] => {
    const declared = declaredRows(nodes, names);
    if (declared.length > 0) return declared.map(shapeNamed);
    const signature = JSON.stringify([...names].sort());
    const known = asked.get(signature) ?? rowsLike(shapes, own, names);
    asked.set(signature, known);
    return known;
  };

  const walk = (value: unknown, nodes: readonly SchemaNode[]): unknown => {
    if (typeof value !== 'object' || value === null || opaque(value)) return value;
    const copied = open.get(value);
    if (copied !== undefined) return copied;
    const said = saidByJson(value);
    if (said !== undefined && said !== value) {
      return typeof said === 'object' && said !== null ? walk(said, nodes) : value;
    }
    if (Array.isArray(value)) {
      const list: unknown[] = [];
      open.set(value, list);
      const items = nodes.flatMap((node) => arms(node.items));
      for (const one of value) list.push(walk(one, items));
      open.delete(value);
      return list;
    }
    const entries = Object.entries(value);
    const rows = rowsAt(
      nodes,
      entries.map(([name]) => name),
    );
    const out: Record<string, unknown> = {};
    open.set(value, out);
    for (const [name, held] of entries) {
      const verdict = verdictOn(rows, name);
      if (verdict === 'mark') put(out, name, REDACTED);
      else if (verdict === 'keep') {
        const declared = nodes.flatMap((node) => under(node, name));
        put(out, name, walk(held, declared));
      }
    }
    open.delete(value);
    return out;
  };
  return walk(answer, arms(root));
}

/** What `output` declares under one property. A row's own columns are values, never more rows. */
function under(node: SchemaNode, name: string): readonly SchemaNode[] {
  if (brandOf(node) !== undefined) return [];
  const properties = node.properties ?? {};
  return arms(Object.hasOwn(properties, name) ? properties[name] : node.valueNode);
}
