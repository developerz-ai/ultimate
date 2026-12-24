// One registered entity → the flat facts the derivation reads, in declaration order.
//
// Two things are not one-to-one and are decided here, once. Money stays ONE property: the
// admin renders rows, and a row carries `{ minor, currency }` where the migration emits two
// physical columns. And a foreign key is read back from `$describe()`, because the binding
// that turns `() => orgs.id` into `"orgs.id"` is private to @ultimat3/entity.

import { isUltimateError } from '@ultimat3/core';
import { SchemaUnsupportedError, toWireSchema, type WireJsonSchema } from '@ultimat3/schema';
import { AdminFieldUnsupportedError } from './errors';
import type { AdminColumnMeta, AdminEntity, AdminEntityIndex } from './registry';

export interface AdminColumnReference {
  /** The entity the value points at. */
  readonly entity: string;
  /** The column the value IS a value of — the honest default label for the reference. */
  readonly column: string;
}

/** One column, flattened. Everything `fields.ts` and `resource.ts` decide from. */
export interface AdminColumnFacts {
  /** Property key on the row: what a form input, a filter and an MCP argument are named. */
  readonly name: string;
  /** The entity's column kind, mapped to a widget by `fields.ts`. */
  readonly kind: string;
  readonly nullable: boolean;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  /** An index serves a filter on it: the column's own, or one `entity({ indexes })` declares. */
  readonly index: boolean;
  /** Written by the DB or the framework (`id`, `createdAt`): read-only in every form. */
  readonly generated: boolean;
  /** Declared max length. Absent on an unbounded text column, which is prose. */
  readonly length?: number;
  readonly values?: readonly string[];
  readonly references?: AdminColumnReference;
  /** `.default(…)`'s literal: what a create form is drawn with. Absent for a generated default. */
  readonly defaultValue?: unknown;
  /**
   * What a `json()` or `arrayOf()` value is, as JSON Schema: the column's own schema, so an MCP
   * argument is typed by the one judge of the value. `{}` (any) where none can be derived. Absent
   * on every other kind, whose scalar type the field type already says. SQL NULL is `nullable`.
   */
  readonly valueSchema?: WireJsonSchema;
}

const parseReference = (entity: string, property: string, target: string): AdminColumnReference => {
  const dot = target.lastIndexOf('.');
  const entityName = dot < 0 ? '' : target.slice(0, dot);
  const column = dot < 0 ? '' : target.slice(dot + 1);
  if (entityName === '' || column === '') {
    throw new AdminFieldUnsupportedError({
      entity,
      field: property,
      cause: `reference target "${target}" is not "<entity>.<column>", so the admin cannot link it`,
      fix: `references(() => other.id) — pass a column of an entity() result, then: x manifest`,
    });
  }
  return { entity: entityName, column };
};

/**
 * Resolved foreign keys by property. `$describe()` splits a money property into its two
 * physical columns; neither carries a reference, so they simply never match a property here.
 */
const referencesOf = (entity: AdminEntity): ReadonlyMap<string, AdminColumnReference> => {
  const out = new Map<string, AdminColumnReference>();
  for (const column of entity.$describe().columns) {
    if (column.references === null) continue;
    out.set(column.property, parseReference(entity.$name, column.property, column.references));
  }
  return out;
};

/**
 * The declared schema as a tool argument, or `{}` when it cannot be said (`X_SCHEMA_UNSUPPORTED`)
 * — permissive, so the entity's own parse still judges the value. Any other throw is a defect.
 */
const declaredSchema = (schema: unknown): WireJsonSchema => {
  if (schema === undefined) return {};
  try {
    return toWireSchema(schema);
  } catch (error) {
    if (isUltimateError(error) && error.code === SchemaUnsupportedError.code) return {};
    throw error;
  }
};

/** The VALUE's shape; whether the column also takes SQL NULL is `nullable`, beside it. */
const valueSchemaOf = (meta: AdminColumnMeta): WireJsonSchema | undefined => {
  if (meta.kind !== 'jsonb' && meta.kind !== 'array') return undefined;
  return meta.kind === 'array' ? { type: 'array' } : declaredSchema(meta.schema);
};

/** A btree, or the trigram gin a text filter's `contains` runs on. No other answers a comparison. */
const servesFilters = (index: AdminEntityIndex): boolean =>
  index.where === undefined &&
  index.expression === undefined &&
  (index.using === undefined ||
    index.using === 'btree' ||
    (index.using === 'gin' && index.operatorClass === 'gin_trgm_ops'));

/**
 * The properties an index of the entity can be read by: the column it opens with — or the one after
 * the tenant, since the handle scopes every admin read by the tenant first.
 */
const indexedOf = (entity: AdminEntity): ReadonlySet<string> => {
  const property = new Map(
    entity.$describe().columns.map((column) => [column.column ?? column.property, column.property]),
  );
  const out = new Set<string>();
  for (const index of entity.$indexes ?? []) {
    if (!servesFilters(index)) continue;
    const keys = index.columns.map((column) => property.get(column) ?? column);
    const key = keys[0] === entity.$tenantColumn ? keys[1] : keys[0];
    if (key !== undefined) out.add(key);
  }
  return out;
};

const factsFor = (
  name: string,
  meta: AdminColumnMeta,
  indexed: boolean,
  primaryKey: boolean,
  references: AdminColumnReference | undefined,
): AdminColumnFacts => {
  const valueSchema = valueSchemaOf(meta);
  return {
    name,
    kind: meta.kind,
    nullable: !meta.notNull,
    primaryKey,
    unique: meta.unique,
    index: meta.index || indexed,
    // A value the writer never supplies. `.default('free')` is a starting value the operator
    // may still change, so it stays writable — only a generated one is read-only.
    generated: meta.default?.kind === 'generated' || meta.onUpdate !== undefined,
    ...(meta.length === undefined ? {} : { length: meta.length }),
    ...(meta.values === undefined ? {} : { values: meta.values }),
    ...(references === undefined ? {} : { references }),
    ...(meta.default?.kind === 'value' ? { defaultValue: meta.default.value } : {}),
    ...(valueSchema === undefined ? {} : { valueSchema }),
  };
};

const factsOf = (entity: AdminEntity, sealed: boolean): readonly AdminColumnFacts[] => {
  const references = referencesOf(entity);
  const keys = new Set(entity.$primaryKey);
  const indexed = indexedOf(entity);
  return Object.entries(entity.$columns)
    .filter(([, column]) => (column.$meta.sealed !== undefined) === sealed)
    .map(([name, column]) =>
      factsFor(
        name,
        column.$meta,
        indexed.has(name),
        column.$meta.primaryKey || keys.has(name),
        references.get(name),
      ),
    );
};

/**
 * Declaration order, which is the order every list, form and MCP schema is built in. A
 * composite key marks each of its members, the way `$describe()` does — the admin then treats
 * them as it treats any key column: addressable, and never editable.
 *
 * A `.sealed()` column is NOT here. Every screen reads a row by column name — `row[field.name]`
 * — and a repository row still answers a sealed property with its plaintext, so a derived field
 * for one is the secret in the list, the detail, the search and the MCP schema. Leaving it out of
 * this list is what makes "never shown" a property of the derivation rather than of each view.
 */
export function adminColumnsOf(entity: AdminEntity): readonly AdminColumnFacts[] {
  return factsOf(entity, false);
}

/**
 * The sealed columns, and only them: what a form may WRITE and nothing may read. Separate from
 * `adminColumnsOf` so no caller can iterate one list and render both.
 */
export function adminSealedColumnsOf(entity: AdminEntity): readonly AdminColumnFacts[] {
  return factsOf(entity, true);
}

/**
 * The properties the entity's full-text vector is computed from. The vector names physical columns
 * and everything downstream names properties, so the crossing is made here.
 */
export function searchSourcesOf(entity: AdminEntity): readonly string[] {
  const physical = new Set((entity.$search?.sources ?? []).map((source) => source.column));
  if (physical.size === 0) return [];
  return entity
    .$describe()
    .columns.filter((column) => physical.has(column.column ?? column.property))
    .map((column) => column.property);
}
