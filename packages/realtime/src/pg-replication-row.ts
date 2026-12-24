// Single responsibility: the two row images of one replicated change — a physical tuple pair
// becomes the `before`/`after` the matcher's predicates are written against, plus the properties
// `after` could not carry. Split out of `pg-replication.ts`, which decides ordering and nothing else.

import { logger, renderFixShellArg, renderThrowable } from '@ultimat3/core';
import { tenantColumnOfTable, tenantIn } from './change-tenant';
import { ReplicationProtocolError } from './errors';
import { isRow, type LiveRow } from './json';
import { entityRow, omittedProperties } from './pg-entity-row';
import type { PhysicalRow } from './pg-values';
import type { PgRelation } from './pgoutput';

export interface ReplicatedImages {
  readonly before: LiveRow | null;
  readonly after: LiveRow | null;
  /** Properties missing from `after` because Postgres logged no value for them. Usually empty. */
  readonly omitted: readonly string[];
  /** The row holds a value its entity refuses: only the key and the tenant are here (`unread`). */
  readonly unread?: true;
}

/**
 * An UPDATE that leaves an out-of-line (TOAST) value untouched logs no bytes for it, so the new
 * tuple arrives without that column. Published as it stood, the change read as the whole row: the
 * window adopted it, and every later snapshot served the row with the column gone.
 *
 * Under REPLICA IDENTITY FULL the old tuple carries the value and the column did not change, so it
 * is copied across and nothing is missing. Under any other identity the old tuple is the key alone
 * — its other columns are NULL placeholders, not values — so the column is NAMED instead, and the
 * consumer re-reads the row rather than adopting a partial one.
 */
export function replicatedImages(
  relation: PgRelation,
  oldTuple: PhysicalRow | null,
  newTuple: PhysicalRow | null,
  unchanged: readonly string[],
): ReplicatedImages {
  try {
    return images(relation, oldTuple, newTuple, unchanged);
  } catch (thrown) {
    // A table with no entity or no id is a declaration to fix, whichever row shows it first.
    if (thrown instanceof ReplicationProtocolError) throw thrown;
    return unread(relation, oldTuple, newTuple, thrown);
  }
}

const tables = new Set<string>();

/** For a test: what was said is forgotten. */
export const forgetUnread = (): void => tables.clear();

/**
 * One row the entity's own columns refuse: `infinity` in a timestamp, a state the code no longer
 * names. Thrown, it ended the stream, and Postgres sent it again to every one after: no tenant's
 * lists moved until somebody edited that row. So it goes on as the change it is, with its key and
 * its tenant, and the nodes read the lists that show it — where the same refusal is that list's.
 */
function unread(
  relation: PgRelation,
  oldTuple: PhysicalRow | null,
  newTuple: PhysicalRow | null,
  thrown: unknown,
): ReplicatedImages {
  const table = relation.name;
  if (!tables.has(table)) {
    tables.add(table);
    const columns = [newTuple, oldTuple].flatMap((tuple) => refusedIn(relation, tuple));
    const where = columns[0] === undefined ? 'a value' : `a value in ${columns[0]}`;
    logger.error('realtime.change_unread', {
      cause: `a row of "${table}" holds ${where} its entity refuses, so its change went out without the row and every list that shows it is read again: ${renderThrowable(thrown)}`,
      fix: `psql "$DATABASE_URL" -c 'TABLE "${renderFixShellArg(table, '<table>')}" LIMIT 20'   # find the value, then correct the row or widen the column in the entity`,
      table,
    });
  }
  const before = keyOf(relation, oldTuple);
  const after = keyOf(relation, newTuple);
  return {
    before,
    after,
    omitted: omittedProperties(relation, after ?? before ?? {}),
    unread: true,
  };
}

const reads = (relation: PgRelation, physical: PhysicalRow): boolean => {
  try {
    entityRow(relation, physical, 'after');
    return true;
  } catch {
    return false;
  }
};

/** The column without which the row reads: the parser that refused it does not say its name. */
function refusedIn(relation: PgRelation, physical: PhysicalRow | null): readonly string[] {
  if (physical === null || reads(relation, physical)) return [];
  return Object.keys(physical).filter((name) => {
    const { [name]: _refused, ...rest } = physical;
    return reads(relation, rest);
  });
}

/** The columns that say whose row it is and which: each one read on its own, or left out. */
function keyOf(relation: PgRelation, physical: PhysicalRow | null): LiveRow | null {
  if (physical === null) return null;
  const tenant = tenantColumnOfTable(relation.name);
  const wanted = new Set(tenant === null ? ['id'] : ['id', tenant]);
  const row: PhysicalRow = {};
  for (const [name, value] of Object.entries(physical)) {
    // Each column read is a decode of its own, and once both are here no other can say either.
    if (wanted.size === 0) break;
    try {
      const read = entityRow(relation, { [name]: value }, 'after');
      for (const property of wanted) {
        const key = read[property];
        if (key === undefined) continue;
        row[property] = key;
        wanted.delete(property);
      }
    } catch {
      // The refused value itself, which is what is being left out.
    }
  }
  const id = row['id'];
  if (typeof id === 'number') row['id'] = String(id);
  return row as LiveRow;
}

function images(
  relation: PgRelation,
  oldTuple: PhysicalRow | null,
  newTuple: PhysicalRow | null,
  unchanged: readonly string[],
): ReplicatedImages {
  const before = toRow(relation, oldTuple, 'before');
  if (newTuple === null || unchanged.length === 0) {
    return { before, after: toRow(relation, newTuple, 'after'), omitted: [] };
  }
  // Null-prototype, as the decoder built it: a column name is off the wire.
  const filled: PhysicalRow = Object.assign(Object.create(null) as PhysicalRow, newTuple);
  let missing = 0;
  for (const name of unchanged) {
    if (relation.replicaIdentity === 'f' && oldTuple !== null && Object.hasOwn(oldTuple, name)) {
      const kept = oldTuple[name];
      if (kept !== undefined) filled[name] = kept;
    } else {
      missing += 1;
    }
  }
  const after = toRow(relation, filled, 'after');
  return {
    before,
    after,
    omitted: missing === 0 || after === null ? [] : omittedProperties(relation, after),
  };
}

/** A physical tuple becomes the row the matcher's predicates are written against, or nothing. */
function toRow(
  relation: PgRelation,
  physical: PhysicalRow | null,
  image: 'before' | 'after',
): LiveRow | null {
  if (physical === null) return null;
  const row = entityRow(relation, physical, image);
  // A bigserial id decodes as a number inside `Number.isSafeInteger` range and as text outside it,
  // so the same table would otherwise identify small rows by number and large ones by string.
  // `LiveRow.id`, `RowPatch.id` and every cursor are text: the identity is normalised once, here.
  const id = row['id'];
  if (typeof id === 'number' && Number.isSafeInteger(id)) row['id'] = String(id);
  if (isRow(row)) return row;
  throw new ReplicationProtocolError({
    stage: 'stream',
    detail: `table "${relation.name}" replicated a row with no text id column`,
    fix: `give ${relation.name} an id column, or drop it from the publication and the entity list`,
  });
}

/**
 * The tenant, hoisted out of the row so fanout filters without parsing it — from the column the
 * table's entity declares (`$tenantColumn`). It read `row.orgId`, so a table declared
 * `tenant: 'workspaceId'` replicated every change with no tenant, into every org's window.
 */
export const tenantOf = (table: string, row: LiveRow | null): string | null =>
  tenantIn(tenantColumnOfTable(table), row);
