// Single responsibility: refuse, at subscribe, a LIVE window ordered by a text column the database
// orders by its collation while the matcher places a patched row by code point
// (`@ultimat3/entity`'s `byCodePoint`, Postgres' `C`): `X_LIVE_ORDER_COLLATION`.

import { UltimateError } from '@ultimat3/core';
import { entityForTable } from '@ultimat3/entity';
import type { QueryShape } from './shape';

/** The kinds Postgres orders by a collation. Every other kind orders the same in both readers. */
const COLLATED = new Set(['text', 'char']);

/** A text column the two readers order differently, and what its declaration can take. */
export interface CollatedText {
  readonly column: string;
  /**
   * Only `text()` returns a `TextColumn`, the one builder with `.collate()`: `enumerated()`,
   * `url()`, `tz()`, `locale()` and a reflected `char` are text in Postgres with no way to declare
   * one, so the fix printed for them is a different order key, never a call that does not exist.
   */
  readonly collatable: boolean;
  /** The column's own `text(…)` call, its length bound kept — what `.collate('C')` is appended to. */
  readonly declaration?: string;
}

/** The order key the two readers disagree on, and the two ways out the entity really offers. */
export interface DivergentOrderKey extends CollatedText {
  /** A column of the same entity both readers order alike, when it declares one. */
  readonly alternative?: string;
  /** An unused name for a timestamp when the entity has no suitable key. */
  readonly newOrderKey?: string;
}

/** The kinds both readers order alike, best order key first: an instant, then a number, then an id. */
const AGREED: readonly string[] = ['timestamptz', 'date', 'integer', 'bigint', 'numeric', 'uuid'];

type Columns = NonNullable<ReturnType<typeof entityForTable>>['$columns'];

function unusedOrderKey(columns: Columns): string {
  if (!Object.hasOwn(columns, 'createdAt')) return 'createdAt';
  let key = 'liveOrderAt';
  for (let suffix = 2; Object.hasOwn(columns, key); suffix += 1) key = `liveOrderAt${suffix}`;
  return key;
}

/**
 * The best key the matcher and Postgres order alike, other than `except` — a `text().collate('C')`
 * column last. A sealed column is ciphertext, no order key at all. `undefined`: the entity has none.
 */
function agreedKey(columns: Columns, except: string): string | undefined {
  let best: string | undefined;
  let rank: number = AGREED.length + 1;
  for (const [key, column] of Object.entries(columns)) {
    const meta = column.$meta;
    if (key === except || meta.sealed !== undefined) continue;
    const codePoint = COLLATED.has(meta.kind) && meta.collation === 'C';
    const at = codePoint ? AGREED.length : AGREED.indexOf(meta.kind);
    if (at >= 0 && at < rank) {
      best = key;
      rank = at;
    }
  }
  return best;
}

/**
 * `column` as a text Postgres orders by a collation, or `undefined`: a column nothing declares has no
 * kind to judge, and a `text().collate('C')` one is code-point order on both sides.
 */
function collatedIn(columns: Columns, column: string): CollatedText | undefined {
  // `hasOwn`, as `column-kinds.ts` reads it: a column name is caller data, never a prototype key.
  const declared = Object.hasOwn(columns, column) ? columns[column] : undefined;
  const meta = declared?.$meta;
  if (meta === undefined || !COLLATED.has(meta.kind) || meta.collation === 'C') return undefined;
  // The builder's own surface, read as a value: no `ColumnMeta` field restates what it is.
  const collatable = typeof Reflect.get(declared ?? {}, 'collate') === 'function';
  if (!collatable) return { column, collatable };
  const declaration = meta.length === undefined ? 'text()' : `text({ max: ${meta.length} })`;
  return { column, collatable, declaration };
}

/** `collatedIn`, of a relation by its name. */
export function collatedText(relation: string, column: string): CollatedText | undefined {
  const columns = entityForTable(relation)?.$columns;
  return columns === undefined ? undefined : collatedIn(columns, column);
}

/**
 * The first DECLARED order key the matcher and the database order differently, or `undefined`. The
 * `id` tiebreak is `totalOrder`'s, and decides only inside a tie.
 */
export function divergentOrderKey(shape: QueryShape): DivergentOrderKey | undefined {
  const columns = entityForTable(shape.entity)?.$columns;
  if (columns === undefined) return undefined;
  for (const key of shape.orderBy) {
    const text = collatedIn(columns, key.column);
    if (text === undefined) continue;
    const alternative = agreedKey(columns, key.column);
    return {
      ...text,
      ...(alternative === undefined ? { newOrderKey: unusedOrderKey(columns) } : { alternative }),
    };
  }
  return undefined;
}

/** The edit that puts a `text()` column in code-point order in both readers. */
export const collateFix = (entity: string, { column, declaration }: CollatedText): string =>
  `${column}: ${declaration ?? 'text()'}.collate('C')  # append .collate('C') to the existing declaration in entity ${entity}, its other modifiers kept, then x db gen "${entity} ${column} collate C"`;

/** A window ordered by text would be patched into a place the next read does not put the row. */
export class QueryLiveOrderCollationError extends UltimateError {
  constructor(name: string, entity: string, divergent: DivergentOrderKey) {
    const { column, collatable, alternative, newOrderKey = 'createdAt' } = divergent;
    const reorder =
      alternative === undefined
        ? `${newOrderKey}: timestamp().defaultNow(), // 1. Add to entity ${entity}. 2. Run \`x db gen "${entity} ${newOrderKey}"\`. 3. Use .orderBy('${newOrderKey}') in live query "${name}".`
        : `.orderBy('${alternative}') // use this order in live query "${name}"`;
    const collate = collateFix(entity, divergent);
    super({
      code: 'X_LIVE_ORDER_COLLATION',
      cause: `live query "${name}" is ordered by the text column ${entity}.${column}, which Postgres orders by its collation and the live matcher by code point, so a patched row can land where the next read does not put it`,
      fix: !collatable
        ? reorder
        : alternative === undefined
          ? collate
          : `${collate} — or ${reorder}`,
    });
  }
}

/** Called by `toLiveQuery` at subscribe time, in every environment: refuses a divergent order key. */
export function assertLiveOrderCollation(name: string, shape: QueryShape): void {
  const divergent = divergentOrderKey(shape);
  if (divergent !== undefined)
    throw new QueryLiveOrderCollationError(name, shape.entity, divergent);
}
