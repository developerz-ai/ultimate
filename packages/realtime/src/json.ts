// The JSON value domain shared by the wire, the matcher, and the local store. This package now
// owns NO hash at all.
//
// `canonicalJson` and `stableDigest` USED to live here and are `@ultimat3/core`'s now: they were a
// third copy of one injective canonical form and one sharing-key hash, beside `@ultimat3/action`'s
// and `@ultimat3/query`'s, and the copies had already diverged. `fnv1a` stayed for one job — a
// cursor's result-set digest — and went with it (2026-08-24) when `LiveCursor.digest` was deleted
// for having no reader. A 32-bit hash nothing calls is a hash the next caller reaches for as a
// sharing key, which is the one thing it must never be.

import { isJsonObject } from '@ultimat3/core/page';

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

/**
 * Every row that crosses the wire or lands in the local store is identified by `id`. `LiveRow`, not
 * `Row`: core's `Row` (`conflict-policy.ts`) is any keyed record and entity's `Row` an expression
 * row; three types under one name was an import that type-checked against the wrong one.
 */
export type LiveRow = JsonObject & { id: string };

export type RowOp = 'insert' | 'update' | 'delete';

/**
 * The minimal delta for one row in one subscription's result set.
 * `index` is present only for ordered result sets, so a client can splice instead of re-sort.
 */
export interface RowPatch {
  readonly op: RowOp;
  readonly id: string;
  /** `null` for deletes. For updates this is the changed columns only, never the whole row. */
  readonly row: JsonObject | null;
  readonly lsn: string;
  readonly index?: number;
  /**
   * The row's RECORD key when it is not its `id` — the entity's primary key, rendered by its
   * projection on the server. Absent means the key is the `id`.
   */
  readonly key?: string;
  /**
   * The write that made this patch's change (`ChangeEvent.write`), held only on the RETAINED
   * patch so a delta resume can name it. Server-side only: a frame names its writes once, in
   * `PatchFrame.writes`, so `live-resume.ts` strips it before sending and `decode` never reads it.
   */
  readonly write?: string;
}

/**
 * Core's `isJsonObject`, read as the wire's value domain. Sound ONLY for a value that came out of
 * `JSON.parse` (a frame, a stored row): every member of one is a `JsonValue` by construction, which
 * is the one thing core's shape check cannot know and so does not claim. One implementation, core's.
 */
export function isParsedJsonObject(value: unknown): value is JsonObject {
  return isJsonObject(value);
}

export function isRow(value: unknown): value is LiveRow {
  return isParsedJsonObject(value) && typeof value['id'] === 'string';
}

/** Whether `row` has a column by that name. Its own: every object inherits a `constructor`. */
export const hasColumn = (row: Readonly<Record<string, unknown>>, name: string): boolean =>
  Object.hasOwn(row, name) && row[name] !== undefined;

/**
 * Sets a column of `row`, whatever its name: `row['__proto__'] = value` sets none, but the prototype.
 * For the server: no page pays for it (`Object.fromEntries` does the same there).
 */
export function setColumn(row: Record<string, unknown>, name: string, value: unknown): void {
  if (name !== '__proto__') row[name] = value;
  else
    Object.defineProperty(row, name, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    });
}

/** Shallow diff used to keep update patches minimal — the pipeline never ships unchanged columns. */
export function changedColumns(before: JsonObject | null, after: JsonObject): JsonObject {
  if (before === null) return after;
  // Made of entries, so a column is one whatever its name, `__proto__` too.
  return Object.fromEntries(
    Object.entries(after).filter(
      ([key, next]) =>
        next !== undefined && !(Object.hasOwn(before, key) && sameJson(before[key], next)),
    ),
  );
}

/**
 * Structural equality over the value domain: arrays by position, plain objects by key whatever
 * their order (Postgres `jsonb` reorders keys), a `Date` by its time. A JSON column is a fresh
 * object on every read, so identity said "changed" for every re-read of an unchanged row.
 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => sameJson(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]));
}
