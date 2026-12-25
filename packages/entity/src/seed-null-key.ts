// Single responsibility: the UPDATE of a seed's `upsert` whose natural key holds a NULL. A unique
// index is `NULLS DISTINCT`, so `on conflict` never matches such a row and inserted one more copy on
// every changed replay; the row the seed has read is written by its primary key instead.

import { upsertPlan } from './bulk-write';
import type { EntityCore } from './entity';
import { isNullish } from './is-null';
import type { Repo, RepoOptions } from './repo';
import { touch } from './touch';
import type { RowPatch } from './types';

export interface NullKeyWrite<Row> {
  /** The row the key read. Its primary key is the address of the write. */
  readonly stored: Row;
  /** What the seed asks for, already parsed. */
  readonly row: Row;
  /** The columns of the natural key. */
  readonly by: readonly (keyof Row & string)[];
  readonly overwrites: readonly (keyof Row & string)[];
  readonly undo: RepoOptions;
}

const pick = <Row>(row: Row, properties: readonly string[]): RowPatch<Row> =>
  Object.fromEntries(
    properties.map((property) => [property, (row as Readonly<Record<string, unknown>>)[property]]),
  ) as RowPatch<Row>;

/**
 * How many rows it wrote: 0 when the key holds no NULL, or when the row went between the read and
 * this write, and the caller's own `upsertAll` is then the write. What a collision may overwrite is
 * `upsertPlan`'s answer, its refusals included, so a NULL in the key changes the address of the
 * write and nothing else.
 */
export const updateByNullKey = async <Row>(
  entity: EntityCore<Row>,
  repo: Repo<Row>,
  { stored, row, by, overwrites, undo }: NullKeyWrite<Row>,
): Promise<number> => {
  if (!by.some((property) => isNullish(row[property]))) return 0;
  const { set } = upsertPlan(entity, [row], by, 'update', overwrites);
  return repo.updateWhere(pick(stored, entity.$primaryKey), pick(touch(entity, row), set), undo);
};
