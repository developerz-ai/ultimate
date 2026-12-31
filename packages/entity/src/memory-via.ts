// Single responsibility: the memory driver's half of a hop, `via` or `none`. Postgres runs the subselect; here
// the hop is resolved, before any row is judged, to an `in` list of the target column's values over
// the target's stored rows that match its (already tenant-scoped) where — its soft delete applied —
// so both drivers answer one question from one plan.

import { columnFor } from './column';
import { kindOf, valueAt } from './cursor';
import { type EntityCore, SOFT_DELETE_COLUMN } from './entity';
import { EntityError } from './errors';
import { answeredNone, rowMatcher } from './memory-match';
import type { MemoryTables } from './memory-same-tenant';
import { isGroup, isHop, orMembers, predicateNodeInvalid, viaValue } from './predicate-node';
import { viaTarget } from './predicate-screen';
import type { Predicate, QueryPlan } from './tenancy';
import { isScopedVia } from './via-scope';

/** Every repository's stored rows, by entity name, per driver — what a hop reads its target from. */
const scans = new WeakMap<MemoryTables, Map<string, () => Iterable<unknown>>>();

/** `memoryRepo` registers its rows here beside its `tables` entry. */
export const registerMemoryScan = (
  tables: MemoryTables,
  name: string,
  rows: () => Iterable<unknown>,
): void => {
  let byName = scans.get(tables);
  if (byName === undefined) {
    byName = new Map();
    scans.set(tables, byName);
  }
  byName.set(name, rows);
};

const isDeleted = (target: EntityCore, row: unknown): boolean => {
  if (!target.$softDelete) return false;
  const stamp = valueAt(row, SOFT_DELETE_COLUMN);
  return stamp !== null && stamp !== undefined;
};

/**
 * A target no `database()` call gave this driver, under a `none`. Read as an empty table it would
 * match every row, and a delete would take them all, where Postgres reads the real one.
 */
const unbound = (source: EntityCore, target: EntityCore): EntityError =>
  new EntityError({
    code: 'X_ENTITY_PREDICATE_NODE_INVALID',
    cause: `${source.$name}: a none hop reads ${target.$name}, and no database() call gave that entity to this memory driver, so it holds no rows to look in and every row of ${source.$name} would have none`,
    fix: `database({ ${source.$name}, ${target.$name} })   # name every entity a none hop reads where the handle is made, beside the entity that is read`,
  });

/** `inNone`: whether a `none` stands above, where a target with no rows answers every row. */
const resolveLevel = (
  source: EntityCore,
  where: readonly Predicate[],
  tables: MemoryTables,
  inNone = false,
): readonly Predicate[] =>
  where.map((predicate): Predicate => {
    if (isGroup(predicate)) {
      return { ...predicate, value: resolveLevel(source, orMembers(predicate), tables, inNone) };
    }
    if (!isHop(predicate)) return predicate;
    if (!isScopedVia(predicate.value)) {
      throw predicateNodeInvalid(
        source.$name,
        'a hop reached the driver without readPlan scoping it',
      );
    }
    const target = viaTarget(source, predicate);
    const hop = viaValue(predicate);
    const negated = inNone || predicate.op === 'none';
    const scan = scans.get(tables)?.get(target.$name);
    if (scan === undefined && negated) throw unbound(source, target);
    const inner = resolveLevel(target, hop.where, tables, negated);
    // Under a `via` alone a target this driver holds no repository for answers no row.
    const rows = scan?.() ?? [];
    const values: unknown[] = [];
    // A stored `json()` value is asked for as itself. A bare string in an `in` list is an operand,
    // read as the JSON text it may be (`json-operand.ts`): the string `"5"` found the number 5. And
    // the `null` of a column that takes no NULL is JSON's own, a value like another.
    const json = kindOf(source, predicate.column) === 'jsonb';
    const nullIsValue = json && columnFor(target.$columns, hop.target)?.$meta.notNull === true;
    const isOperand = (stored: unknown): boolean =>
      (json && typeof stored === 'string') || (nullIsValue && stored === null);
    const matches = rowMatcher(target, inner);
    for (const row of rows) {
      if (isDeleted(target, row)) continue;
      if (!matches(row)) continue;
      const stored = valueAt(row, hop.target);
      values.push(isOperand(stored) ? { toJSON: () => stored } : stored);
    }
    // NULL never matches `in (select …)`; dropped so `in`'s own null rule cannot reintroduce it.
    const present = values.filter((value) => value !== null && value !== undefined);
    const named: Predicate = { column: predicate.column, op: 'in', value: present };
    return predicate.op === 'none' ? answeredNone(named) : named;
  });

/** `plan` with every hop answered from this driver's rows. A plan with no hop comes back as is. */
export const resolveMemoryVias = <Row>(
  entity: EntityCore<Row>,
  plan: QueryPlan,
  tables: MemoryTables,
): QueryPlan => {
  const nodes = plan.where.some((predicate) => isGroup(predicate) || isHop(predicate));
  return nodes ? { ...plan, where: resolveLevel(entity as EntityCore, plan.where, tables) } : plan;
};
