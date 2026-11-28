// Single responsibility: refuse, at subscribe, a LIVE window ordered by a text column the database
// orders by its collation while the matcher places a patched row by code point
// (`@ultimat3/entity`'s `byCodePoint`, Postgres' `C`): `X_LIVE_ORDER_COLLATION`.

import { UltimateError } from '@ultimat3/core';
import { entityForTable } from '@ultimat3/entity';
import type { QueryShape } from './shape';

/** The kinds Postgres orders by a collation. Every other kind orders the same in both readers. */
const COLLATED = new Set(['text', 'char']);

/** The order key the two readers disagree on, and whether its builder offers `.collate('C')`. */
export interface DivergentOrderKey {
  readonly column: string;
  /**
   * Only `text()` returns a `TextColumn`, the one builder with `.collate()`: `enumerated()`,
   * `url()`, `tz()`, `locale()` and a reflected `char` are text in Postgres with no way to declare
   * one, so the fix printed for them is a different order key, never a call that does not exist.
   */
  readonly collatable: boolean;
}

/**
 * The first DECLARED order key the matcher and the database order differently, or `undefined`. A
 * relation no entity declares has no kind to judge; a `text().collate('C')` column is code-point
 * order on both sides; the `id` tiebreak is `totalOrder`'s, and decides only inside a tie.
 */
export function divergentOrderKey(shape: QueryShape): DivergentOrderKey | undefined {
  const columns = entityForTable(shape.entity)?.$columns;
  if (columns === undefined) return undefined;
  for (const key of shape.orderBy) {
    // `hasOwn`, as `column-kinds.ts` reads it: a sort key is caller data, never a prototype key.
    const column = Object.hasOwn(columns, key.column) ? columns[key.column] : undefined;
    const meta = column?.$meta;
    if (meta !== undefined && COLLATED.has(meta.kind) && meta.collation !== 'C') {
      // The builder's own surface, read as a value: no `ColumnMeta` field restates what it is.
      return {
        column: key.column,
        collatable: typeof Reflect.get(column ?? {}, 'collate') === 'function',
      };
    }
  }
  return undefined;
}

/** A window ordered by text would be patched into a place the next read does not put the row. */
export class QueryLiveOrderCollationError extends UltimateError {
  constructor(name: string, entity: string, divergent: DivergentOrderKey) {
    const { column, collatable } = divergent;
    const reorder = `order live query "${name}" by a non-text key: .orderBy('createdAt', 'desc').orderBy('id')`;
    super({
      code: 'X_LIVE_ORDER_COLLATION',
      cause: `live query "${name}" is ordered by the text column ${entity}.${column}, which Postgres orders by its collation and the live matcher by code point, so a patched row can land where the next read does not put it`,
      fix: collatable
        ? `${column}: text().collate('C')  # in entity ${entity}, then x db gen "${entity} ${column} collate C" — or ${reorder}`
        : reorder,
    });
  }
}

/** Called by `toLiveQuery` at subscribe time, in every environment: refuses a divergent order key. */
export function assertLiveOrderCollation(name: string, shape: QueryShape): void {
  const divergent = divergentOrderKey(shape);
  if (divergent !== undefined)
    throw new QueryLiveOrderCollationError(name, shape.entity, divergent);
}
