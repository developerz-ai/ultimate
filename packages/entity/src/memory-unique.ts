// Single responsibility: the uniqueness Postgres enforces, enforced by the in-memory driver too —
// the primary key and every unique this process can judge, an index or an invariant
// (`unique-constraints.ts`).
//
// Memory silently REPLACED a row on a duplicate key and ignored
// `unique()` entirely, so a signup race that is a 409 in production was a quiet overwrite under
// `x dev` and in every app test.

import { keyOf } from './batch-read';
import { columnName } from './column';
import { entityUniqueViolation } from './driver-errors';
import type { EntityCore } from './entity';
import { isStrictParity, noteDivergence, STRICT_HINT } from './memory-parity';
import { bindValues } from './pg-row';
import type { RowPatch } from './types';
import { type EnforcedUnique, enforcedUniques, unreadableUniques } from './unique-constraints';

/**
 * The refusal Postgres answers `23505` with: `X_DB_UNIQUE_VIOLATION` carrying `23505`, through
 * `driver-errors.ts` — the one builder every non-Postgres store raises it with
 * (`unique-violation-parity.test.ts` holds it equal to the Postgres driver's).
 */
export const uniqueViolation = (entity: EntityCore, constraint: string): Error =>
  entityUniqueViolation(entity, constraint);

/** A number's kinds: `'2.5'` and `'2.50'` are one key to Postgres, and so are `7` and `'7'`. */
const BY_VALUE: ReadonlySet<string> = new Set(['integer', 'bigint', 'numeric']);

/** A value as a comparable token; `null` answers `undefined` — NULLS DISTINCT, as Postgres. */
const cellOf = (kind: string | undefined, value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return `date:${value.getTime()}`;
  if (kind !== undefined && BY_VALUE.has(kind)) return `n:${keyOf(kind, value)}`;
  if (typeof value === 'string') return `s:${kind === undefined ? value : keyOf(kind, value)}`;
  return `${typeof value}:${JSON.stringify(value)}`;
};

/** Physical column -> kind. A money part is absent: its cells compare as the values they hold. */
const kindsOf = <Row>(entity: EntityCore<Row>): ReadonlyMap<string, string> =>
  new Map(
    Object.entries(entity.$columns)
      .filter(([, column]) => column.$meta.kind !== 'money')
      .map(([property, column]) => [columnName(property, column.$meta), column.$meta.kind]),
  );

/** `lower()` as the column folds it: a `C` collation folds ASCII alone, and leaves `É` as it is. */
const lowered = (value: unknown, ascii: boolean): unknown => {
  if (typeof value !== 'string') return value;
  return ascii ? value.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : value.toLowerCase();
};

/** The physical columns collated `C`. */
const collatedC = <Row>(entity: EntityCore<Row>): ReadonlySet<string> =>
  new Set(
    Object.entries(entity.$columns)
      .filter(([, column]) => column.$meta.collation === 'C')
      .map(([property, column]) => columnName(property, column.$meta)),
  );

/**
 * Each unique constraint's key for a row, in declaration order; `undefined` where a part is NULL and
 * where a partial index does not hold the row.
 */
const keysOf = <Row>(entity: EntityCore<Row>) => {
  const unique = enforcedUniques(entity);
  const kinds = kindsOf(entity);
  const ascii = collatedC(entity);
  return {
    unique,
    keys: (row: Row): readonly (string | undefined)[] => {
      const bound = bindValues(entity, row as unknown as RowPatch<Row>);
      return unique.map((index) => {
        if (index.holds?.(row) === false) return undefined;
        const parts = index.columns.map((name) => {
          const value = bound.get(name);
          return cellOf(kinds.get(name), index.lower ? lowered(value, ascii.has(name)) : value);
        });
        return parts.some((part) => part === undefined) ? undefined : JSON.stringify(parts);
      });
    },
  };
};

/**
 * The first constraint, in declaration order, `collides` answers for that REFUSES the write. One
 * this driver let through before `memory-parity.ts` refuses only when strict, and is told of once
 * otherwise: the rows stay stored, and Postgres would have refused the second.
 */
const refusing = <Row>(
  entity: EntityCore<Row>,
  unique: readonly EnforcedUnique[],
  collides: (i: number) => boolean,
): string | undefined => {
  for (const [i, constraint] of unique.entries()) {
    if (!collides(i)) continue;
    if (constraint.parity !== true || isStrictParity()) return constraint.name();
    noteDivergence({
      code: 'X_DB_UNIQUE_VIOLATION',
      entity: entity.$name,
      subject: constraint.name(),
      cause: `two rows of "${entity.$table}" hold one key of the unique index "${constraint.name()}" (${constraint.columns.join(', ')}), and the memory driver stored both: Postgres refuses the second with 23505`,
      fix: STRICT_HINT,
    });
  }
  return undefined;
};

/** Said on a table's first row, once per index: this driver cannot tell a duplicate under it. */
const noteUnreadable = <Row>(entity: EntityCore<Row>): void => {
  for (const index of unreadableUniques(entity)) {
    noteDivergence({
      code: 'X_DB_UNIQUE_VIOLATION',
      entity: entity.$name,
      subject: index.name,
      cause: `the unique index "${index.name}" on "${entity.$table}" is keyed by SQL the memory driver does not evaluate (${index.expression ?? index.where ?? ''}), so a duplicate Postgres refuses is stored here and no unit test can show it`,
      // Raised in the app's own test process, which no dispatcher spells a fix for, and which could
      // not have loaded this without the install that links `x`.
      fix: `bunx x test live   # prove the conflict on Postgres, in a .live.test.ts for ${entity.$name}`,
    });
  }
};

/** One constraint's keys, counted: a seed or a trigger's raw write may hold one key twice. */
type Taken = Map<string, number>;

const holds = (taken: readonly Taken[], i: number, key: string | undefined): number =>
  key === undefined ? 0 : (taken[i]?.get(key) ?? 0);

const move = (taken: readonly Taken[], keys: readonly (string | undefined)[], by: 1 | -1): void =>
  keys.forEach((key, i) => {
    const at = taken[i];
    if (key === undefined || at === undefined) return;
    const left = (at.get(key) ?? 0) + by;
    if (left > 0) at.set(key, left);
    else at.delete(key);
  });

/**
 * Every unique key a set of rows holds, one count per constraint: a batch is judged against it row
 * by row, each row bound once. A scan of every other row per row — rebound per constraint — made a
 * 1,000-row `insertAll` take tens of seconds.
 *
 * `under` is a second index this one is layered over: a key either holds is taken. `insertAll`
 * judges its batch over the stored rows' index this way, so a batch never copies the table.
 */
export interface UniqueIndex<Row> {
  /** The first constraint, in declaration order, `row` collides on — or `undefined`. */
  clash(row: Row): string | undefined;
  add(row: Row): void;
}

export function uniqueIndex<Row>(
  entity: EntityCore<Row>,
  rows: Iterable<Row>,
  under?: StoredRows<Row>,
): UniqueIndex<Row> {
  const { unique, keys } = keysOf(entity);
  const taken: Taken[] = unique.map(() => new Map());
  const index: UniqueIndex<Row> = {
    clash(row) {
      if (unique.length === 0) return undefined;
      const mine = keys(row);
      return refusing(
        entity,
        unique,
        (i) => holds(taken, i, mine[i]) > 0 || (under?.holds(i, mine[i]) ?? false),
      );
    },
    add(row) {
      if (unique.length > 0) move(taken, keys(row), 1);
    },
  };
  for (const row of rows) index.add(row);
  return index;
}

/**
 * The memory driver's table: a `Map` from store key to row that keeps every unique's keys as rows
 * come and go. Every way a row moves — a write, a delete, a trigger's raw write, an
 * undo run by a rollback, a reset — is a `set`, `delete` or `clear` on this map, so the index
 * cannot miss one. Rebuilt per write, it made N single inserts cost N² (1,100 rows: ~14 s).
 *
 * A row's keys are recorded as it lands and removed by that record, so removal never rebinds.
 */
export class StoredRows<Row> extends Map<string, Row> {
  readonly #entity: EntityCore<Row>;
  readonly #unique;
  readonly #keys;
  readonly #taken: Taken[];
  readonly #held = new Map<string, readonly (string | undefined)[]>();

  constructor(entity: EntityCore<Row>) {
    super();
    const { unique, keys } = keysOf(entity);
    this.#entity = entity;
    this.#unique = unique;
    this.#keys = keys;
    this.#taken = unique.map(() => new Map());
  }

  override set(key: string, row: Row): this {
    if (this.size === 0) noteUnreadable(this.#entity);
    if (this.#unique.length > 0) {
      this.#release(key);
      const keys = this.#keys(row);
      move(this.#taken, keys, 1);
      this.#held.set(key, keys);
    }
    return super.set(key, row);
  }

  override delete(key: string): boolean {
    this.#release(key);
    return super.delete(key);
  }

  override clear(): void {
    for (const taken of this.#taken) taken.clear();
    this.#held.clear();
    super.clear();
  }

  /** Whether constraint `i` holds `key` — for an index layered over this one. */
  holds(i: number, key: string | undefined): boolean {
    return holds(this.#taken, i, key) > 0;
  }

  /**
   * The first constraint, in declaration order, `row` collides on among the stored rows — the row
   * stored under `from` excepted: it is the one `row` replaces. A partial unique holds only the rows
   * its predicate is TRUE of, and one this process cannot read is not in the list: a guess would
   * refuse rows Postgres accepts — the one direction that must never happen.
   */
  clash(row: Row, from?: string): string | undefined {
    if (this.#unique.length === 0) return undefined;
    const own = from === undefined ? undefined : this.#held.get(from);
    const mine = this.#keys(row);
    return refusing(this.#entity, this.#unique, (i) => {
      const key = mine[i];
      return holds(this.#taken, i, key) - (key !== undefined && own?.[i] === key ? 1 : 0) > 0;
    });
  }

  #release(key: string): void {
    const keys = this.#held.get(key);
    if (keys === undefined) return;
    move(this.#taken, keys, -1);
    this.#held.delete(key);
  }
}
