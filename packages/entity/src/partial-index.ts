// Single responsibility: which rows a partial index holds, judged in process. The predicate is
// written in the invariant language, so the `Expr` that became the SQL also reads a row; it is kept
// beside the `IndexDef`, never on it, because a definition is described, hashed and compared.

import type { Expr, Row } from './expr';
import { verdictOf } from './expr-verdict';
import type { IndexDef } from './index-def';

export type RowTest = (row: unknown) => boolean;

const predicates = new WeakMap<IndexDef, RowTest>();

/**
 * Only TRUE puts a row in the index. A CHECK passes on unknown and an index `where` does not, so
 * `Expr.holds` would refuse two rows with a NULL state that Postgres stores side by side.
 */
export const markPartial = (index: IndexDef, where: Expr | undefined): IndexDef => {
  if (where !== undefined) {
    const verdict = verdictOf(where);
    predicates.set(index, (row) => verdict(row as Row) === true);
  }
  return index;
};

/** `copy` is `index` under another build option (`distinctIndexes`): it holds the same rows. */
export const samePartial = (index: IndexDef, copy: IndexDef): IndexDef => {
  const held = predicates.get(index);
  if (held !== undefined) predicates.set(copy, held);
  return copy;
};

/** `undefined` for an index with a `where` nothing here can read: one not built by `entity()`. */
export const rowsHeldBy = (index: IndexDef): RowTest | undefined => predicates.get(index);
