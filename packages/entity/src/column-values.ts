// Two things every column builder needs and neither owns: how a rejected value is DESCRIBED, and
// the CHECK a closed set of values emits. Here rather than in `columns.ts` so `enum-column.ts` can
// read them without importing the file that imports it.

import { literal } from '@ultimat3/db';
import { describeValue } from '@ultimat3/schema';
import { refuseColumn } from './refuse';
import { hasNul, storeText } from './storable-text';

/**
 * The rejected value, rendered as its SHAPE and never its content — `@ultimat3/schema`'s
 * `describeValue`, the same renderer every builtin validator fails through, so a column and a
 * schema describe one bad value the same way.
 *
 * WHY it is not `String(value)`: a column rejection is not a private diagnostic. It becomes
 * `X_INVARIANT_VIOLATED`'s `cause` and a `$view` issue, which `@ultimat3/http` returns to the
 * caller AND writes into the log line — and core's logger redacts by KEY, so a value baked into a
 * message has no key left to redact. `text()` on a password field wrote the mistyped password to
 * the central log index in cleartext and into the user's own network tab; a `uuid()` holding an
 * API key surrogate does the same. A column is the worse half of that pair, because the value can
 * arrive from the DATABASE — so the leak is not bounded by what someone just typed.
 *
 * `got` stays `got` and the "expected …" half is untouched: only what follows it changes.
 */
export const got = (value: unknown): string => `got ${describeValue(value)}`;

/**
 * The value list of a closed set, quoted by `@ultimat3/db`'s `literal()` — the framework's one
 * splice rule, imported downward rather than restated. This file carried its own
 * `'${v.replaceAll("'", "''")}'` and `expr.ts` carried the same line; two copies of an escape is two
 * places a hardening has to land, and only one of them ever does. The members are an APP's own
 * `enumerated([...])` array, so they reach `create table` as text nothing validated.
 *
 * `.text` because a column's `check` is a bare string all the way to the DDL, not a `SqlFragment`.
 */
export const oneOf =
  (values: readonly string[]) =>
  (name: string): string =>
    `${name} in (${values.map((value) => literal(value).text).join(', ')})`;

/**
 * U+0000 is the one character a Postgres `text` value cannot hold (SQLSTATE 22021). Refused in the
 * column parser for the reason every rule in this package is: the memory driver would store what
 * production answers `X_DB_STATEMENT_FAILED` for. `t.string` refuses it at the wire first; this is
 * the same rule for a value that reached the row by any other path — a job, a seed, an import. Half
 * an emoji is stored as the server stores it (`storable-text.ts`).
 */
export const textValue = (value: string): string =>
  hasNul(value)
    ? refuseColumn(
        'format',
        `expected text without a NUL character (U+0000), ${got(value)} that contains one`,
        "value.replaceAll('\\u0000', '')   // strip it at the call site — Postgres text cannot store U+0000; binary content is bytea()",
      )
    : storeText(value);
