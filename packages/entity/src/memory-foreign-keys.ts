// Single responsibility: what deleting a row does to the rows that reference it — `onDelete`'s
// cascade and set null, and the refusal every other key answers — over one memory driver's tables.
// This driver deleted the parent and left its children, so a test that counted them after a delete
// proved the opposite of production. Strict it acts as Postgres does, else it says so once per key.
//
// A child whose parent is MISSING when it is written stays accepted (`memory-same-tenant.ts`): that
// refusal would break every fixture that builds one row without its parents.

import { driverError, sameTenantKeyName } from '@ultimat3/db';
import { keyOf } from './batch-read';
import { kindOf, valueAt } from './cursor';
import { describeReferences } from './describe';
import type { EntityCore } from './entity';
import { isNoted, isStrictParity, noteDivergence, STRICT_HINT } from './memory-parity';
import type { MemoryTables } from './memory-same-tenant';
import type { ReferenceDescription } from './registry';
import type { Tx } from './repo';

/** One table's rows as a key's action reaches them: below every seam, its own triggers run. */
export interface ReferencingRows {
  readonly entity: EntityCore;
  values(): Iterable<unknown>;
  /** `inTransaction`: whether the DELETE ran in one, which is when its history names an actor. */
  remove(row: unknown, tx: Tx, inTransaction: boolean): void;
  replace(before: unknown, after: unknown, tx: Tx, inTransaction: boolean): void;
}

interface Edge {
  readonly child: ReferencingRows;
  readonly key: ReferenceDescription;
}

/** Every repository's rows, by entity name, per driver — `memory-via.ts`' shape. */
const byDriver = new WeakMap<MemoryTables, Map<string, ReferencingRows>>();

/** `memoryRepo` registers its rows here beside its `tables` entry. */
export const registerReferencingRows = (tables: MemoryTables, rows: ReferencingRows): void => {
  const held = byDriver.get(tables) ?? new Map<string, ReferencingRows>();
  held.set(rows.entity.$name, rows);
  byDriver.set(tables, held);
};

/** An entity's own keys, resolved at the first delete: a thunk cannot be answered at declaration. */
const keysOf = new WeakMap<EntityCore, readonly ReferenceDescription[]>();

const referencesOf = (entity: EntityCore): readonly ReferenceDescription[] => {
  const known = keysOf.get(entity);
  if (known !== undefined) return known;
  const keys = describeReferences(entity.$name, Object.entries(entity.$columns));
  keysOf.set(entity, keys);
  return keys;
};

const edgesInto = (parent: EntityCore, tables: MemoryTables): readonly Edge[] =>
  [...(byDriver.get(tables)?.values() ?? [])].flatMap((child) =>
    referencesOf(child.entity)
      .filter((key) => key.targetEntity === parent.$name)
      .map((key) => ({ child, key })),
  );

/**
 * One end of `key` in `row`, spelled the same from either side. A same-tenant key is the pair
 * `(tenant, value)`: two tenants may hold one slug, and a delete in one is nothing to the other's
 * children. `undefined` when a column of it is NULL, which references nothing.
 */
const endOf = (
  entity: EntityCore,
  key: ReferenceDescription,
  property: string,
  row: unknown,
): string | undefined => {
  const tenant = key.sameTenant === null ? null : entity.$tenantColumn;
  const cells: string[] = [];
  for (const each of tenant === null ? [property] : [tenant, property]) {
    const value = valueAt(row, each);
    if (value == null) return undefined;
    cells.push(keyOf(kindOf(entity, each) ?? '', value));
  }
  return JSON.stringify(cells);
};

/** The referenced ends `rows` held. */
const referencedBy = (
  parent: EntityCore,
  key: ReferenceDescription,
  rows: readonly unknown[],
): ReadonlySet<string> =>
  new Set(rows.flatMap((row) => endOf(parent, key, key.targetProperty, row) ?? []));

const isReferencing =
  ({ child, key }: Edge, gone: ReadonlySet<string>) =>
  (row: unknown): boolean => {
    const end = endOf(child.entity, key, key.property, row);
    return end !== undefined && gone.has(end);
  };

const constraintOf = ({ child, key }: Edge): string =>
  key.sameTenant === null
    ? `${child.entity.$table}_${key.column}_fkey`
    : sameTenantKeyName(child.entity.$table, key.column);

/** `23503`, from the DELETE's side: a row still references the one that went. */
const stillReferenced = (parent: EntityCore, edge: Edge): Error => {
  const constraint = constraintOf(edge);
  return driverError(`delete from ${parent.$table}`, {
    code: '23503',
    constraint,
    message: `update or delete on table "${parent.$table}" violates foreign key constraint "${constraint}" on table "${edge.child.entity.$table}"`,
  });
};

const WHAT_POSTGRES_DOES = {
  cascade: 'Postgres deletes them with it',
  'set null': 'Postgres sets that column to NULL in each',
  refuse: 'Postgres refuses the delete with 23503',
} as const;

type Action = keyof typeof WHAT_POSTGRES_DOES;

const actionOf = ({ key }: Edge): Action =>
  key.onDelete === 'cascade' || key.onDelete === 'set null' ? key.onDelete : 'refuse';

interface Removed {
  readonly parent: EntityCore;
  readonly rows: readonly unknown[];
}

/** Every key a delete from `parent` can reach, through the cascades between. */
const edgesReached = (parent: EntityCore, tables: MemoryTables): readonly Edge[] => {
  const reached: Edge[] = [];
  const from = new Set<EntityCore>([parent]);
  for (const each of from) {
    for (const edge of edgesInto(each, tables)) {
      reached.push(edge);
      if (actionOf(edge) === 'cascade') from.add(edge.child.entity);
    }
  }
  return reached;
};

const isEdgeNoted = (edge: Edge): boolean => isNoted(edge.child.entity.$name, constraintOf(edge));

const say = (deleted: EntityCore, edge: Edge): void => {
  const { child, key } = edge;
  const action = actionOf(edge);
  const it =
    key.targetEntity === deleted.$name ? 'it' : `a "${key.targetTable}" row that goes with it`;
  noteDivergence({
    ...(action === 'refuse' ? { code: 'X_DB_FOREIGN_KEY_VIOLATION' } : {}),
    entity: child.entity.$name,
    subject: constraintOf(edge),
    cause: `a row of "${deleted.$table}" was deleted while rows of "${child.entity.$table}" reference ${it} by ${key.column}, and the memory driver left them as they were: ${WHAT_POSTGRES_DOES[action]}`,
    fix: STRICT_HINT,
  });
};

/**
 * What the delete would have set off, level by level as `actOn` does it, and no row touched. A key
 * two cascades down refuses the whole DELETE, so with one of those the cascades above it are not
 * what Postgres does, and only the refusal is said.
 */
const note = (deleted: EntityCore, tables: MemoryTables, rows: readonly unknown[]): void => {
  if (edgesReached(deleted, tables).every(isEdgeNoted)) return;
  const taken = new Set<unknown>();
  const moved: Edge[] = [];
  let level: readonly Removed[] = [{ parent: deleted, rows }];
  while (level.length > 0) {
    const next: Removed[] = [];
    const refusals: { readonly edge: Edge; readonly references: (row: unknown) => boolean }[] = [];
    for (const { parent, rows: gone } of level) {
      for (const edge of edgesInto(parent, tables)) {
        const references = isReferencing(edge, referencedBy(parent, edge.key, gone));
        if (actionOf(edge) === 'refuse') {
          refusals.push({ edge, references });
          continue;
        }
        const children = [...edge.child.values()].filter(
          (row) => !taken.has(row) && references(row),
        );
        if (children.length === 0) continue;
        moved.push(edge);
        if (actionOf(edge) !== 'cascade') continue;
        for (const row of children) taken.add(row);
        next.push({ parent: edge.child.entity, rows: children });
      }
    }
    // After the level's cascades: a row one of them took references nothing any more.
    const refused = refusals.filter(({ edge, references }) =>
      [...edge.child.values()].some((row) => !taken.has(row) && references(row)),
    );
    if (refused.length > 0) {
      for (const { edge } of refused) say(deleted, edge);
      return;
    }
    level = next;
  }
  for (const edge of moved) say(deleted, edge);
};

/** One level: every cascade and set null out of `level`, then the keys that refuse it. */
const actOn = (
  level: readonly Removed[],
  tables: MemoryTables,
  tx: Tx,
  inTransaction: boolean,
): readonly Removed[] => {
  const next: Removed[] = [];
  const refusals: { parent: EntityCore; edge: Edge; gone: ReadonlySet<string> }[] = [];
  for (const { parent, rows } of level) {
    for (const edge of edgesInto(parent, tables)) {
      const { child, key } = edge;
      const gone = referencedBy(parent, key, rows);
      if (gone.size === 0) continue;
      if (key.onDelete !== 'cascade' && key.onDelete !== 'set null') {
        refusals.push({ parent, edge, gone });
        continue;
      }
      const children = [...child.values()].filter(isReferencing(edge, gone));
      if (key.onDelete === 'cascade') {
        for (const row of children) child.remove(row, tx, inTransaction);
        if (children.length > 0) next.push({ parent: child.entity, rows: children });
        continue;
      }
      for (const row of children) {
        child.replace(row, { ...(row as object), [key.property]: null }, tx, inTransaction);
      }
    }
  }
  for (const { parent, edge, gone } of refusals) {
    const references = isReferencing(edge, gone);
    for (const row of edge.child.values()) {
      if (references(row)) throw stillReferenced(parent, edge);
    }
  }
  return next;
};

/**
 * Called once the rows of one DELETE are gone, inside the scope that undoes them. Level by level,
 * because Postgres queues what a cascade sets off behind the checks already waiting: a plain key
 * into the parent refuses a child that a cascade would only have reached through another table.
 *
 * Within one level Postgres goes by the order the keys were created in, which the migrations know
 * and this process does not. The cascades go first here: never a refusal Postgres does not make.
 */
export const applyForeignKeys = (
  entity: EntityCore,
  tables: MemoryTables,
  removed: readonly unknown[],
  tx: Tx,
  inTransaction: boolean,
): void => {
  if (removed.length === 0) return;
  if (!isStrictParity()) {
    note(entity, tables, removed);
    return;
  }
  let level: readonly Removed[] = [{ parent: entity, rows: removed }];
  while (level.length > 0) level = actOn(level, tables, tx, inTransaction);
};
