// The shared rate-limit store: one Postgres table, one `insert … on conflict` per take and a plain
// `select` per peek, so N replicas count against one bucket. Without it `rateLimit.scope: 'shared'`
// is a declaration nothing can satisfy while `docker/helm/values.yaml` runs `replicas: 3`.
// Statements are spelled out so an agent can run the exact one it saw in a log.

import type { PgExecutor, Scheduler } from '@ultimat3/core';
import { type TableStorage, tableDdl, tableStorage } from '@ultimat3/db';
import type { RateLimitDecision, RateLimitScope, RateLimitStore } from './rate-limit';
import { rateLimitDecision } from './rate-limit';
import {
  defaultRateLimitTime,
  RATE_LIMIT_CLOCK_SLACK_MS,
  type RateLimitTime,
  SHARED_BUCKET,
} from './rate-limit-clock';
import { degradedFallback, isRateLimitStoreUnreachable } from './rate-limit-degrade';
import { rateLimitStoreUnavailable } from './rate-limit-errors';
import { rateLimitPeek, refilledTokens } from './rate-limit-peek';
import { storeDeadline } from './rate-limit-store-deadline';

/**
 * How the table is STORED, one declaration the DDL below renders, the framework-schema apply
 * re-applies to an existing table and drift compares against `pg_class`.
 *
 * `unlogged`: a take writes no WAL — it was a whole-row WAL record per request (production: 10,540
 * upserts, 3,259 autovacuums on a 160 kB table). The price is the crash semantics, and they are
 * the safe direction: after a crash (never after a clean restart or a failover-free upgrade)
 * Postgres truncates an unlogged table, every bucket answers as a missing one — FULL — and the
 * fleet grants one free burst per key. Nothing is ever locked out by it. An unlogged table is not
 * replicated either, so a promoted standby starts the same way. `x_auth_lockouts` is not this
 * table and stays logged: a lockout forgotten by a crash IS the attack it exists to stop.
 *
 * `fillfactor = 70`: room on the page for the new row version, so a take stays a HOT update and
 * never writes the primary-key index.
 */
export const RATE_LIMIT_STORAGE: TableStorage = tableStorage('x_rate_limit', {
  fillfactor: 70,
  unlogged: true,
});

/**
 * Installed by the boot, not by an app migration — the same rule `SQL_IDEMPOTENCY_TABLE` follows,
 * so `x dev`, the container's `web` role and the release-phase `ROLE=migrate` all apply it.
 *
 * `capacity` and `refill_per_second` are STORED, though every take passes them: they are what
 * makes `purgeExpired` able to ask "has this bucket refilled to full?" — the same question the
 * memory store answers with `forgetAtMs` — instead of guessing an idle TTL that is wrong for any
 * app declaring a window longer than the guess.
 *
 * `updated_at` is written once, by its default at the insert, and never by a take: nothing has read
 * it since v31, and the write was a column of every row version. Kept, so a table an earlier boot
 * made and one this boot makes are the same shape.
 */
export const SQL_RATE_LIMIT_TABLE = `
${tableDdl(
  RATE_LIMIT_STORAGE,
  `
  key               text             primary key,
  tokens            double precision not null,
  capacity          double precision not null,
  refill_per_second double precision not null,
  last_ms           bigint           not null,
  spent             boolean          not null,
  updated_at        timestamptz      not null default now()`,
)}

-- v31: never scanned (the purge reads last_ms) and paid on every take. Dropped where an earlier
-- boot created it, idempotent like the rest. Never a semicolon in a comment here: the boot splits
-- this text on it.
drop index if exists x_rate_limit_updated_at_idx;
`;

/**
 * The database's clock in the unit `last_ms` is kept in. `statement_timestamp()`: one value however
 * often a statement reads it, where `clock_timestamp()` moves between two reads, and `now()` is when
 * an enclosing transaction began.
 */
const DATABASE_MS = '(extract(epoch from statement_timestamp()) * 1000)::bigint';

/** The instant a statement measures at: the caller's when it binds one, else the database's own. */
const at = (parameter: string): string => `coalesce(${parameter}::bigint, ${DATABASE_MS})`;

/** The row a bucket is in; 33.2's are under the bare key (`SHARED_BUCKET`). */
const rowOf = (key: string): string => `${SHARED_BUCKET}${key}`;

/** This row was stamped by a clock that was wrong (`RATE_LIMIT_CLOCK_SLACK_MS`). */
const stampedAhead = (now: string): string =>
  `x_rate_limit.last_ms > ${now} + ${RATE_LIMIT_CLOCK_SLACK_MS}`;

/**
 * What the bucket holds after the elapsed refill, before this caller spends anything — capped at
 * `capacity`, never negative elapsed, and full when the row's own instant cannot be right.
 *
 * `excluded.last_ms` is this take's own instant, the one the insert would have stored.
 *
 * It appears four times in the statement below and that repetition is REQUIRED, not sloppiness.
 * Only a direct `x_rate_limit.<column>` reference inside `on conflict do update` reads the row as
 * it is after the lock is taken; a CTE computing it once would read the statement's own snapshot,
 * so two concurrent takes would each compute from the same pre-refill row and one spend would be
 * lost — a free request per race, on the control that exists to refuse them.
 */
const REFILLED =
  `case when ${stampedAhead('excluded.last_ms')} then $2::double precision else ` +
  'least($2::double precision, x_rate_limit.tokens + ' +
  'greatest(0, excluded.last_ms - x_rate_limit.last_ms)::double precision / 1000 * $3::double precision) end';

/**
 * `$1` key, `$2` capacity, `$3` refill per second, `$4` cost, `$5` the caller's `nowMs`, or null for
 * the database's clock: N replicas share this row and no clock of their own (`rate-limit-clock.ts`).
 *
 * `spent` is persisted because the token count alone cannot answer the caller: a take that landed
 * at 0.5 and a refusal that left 0.5 are the same number, and `rateLimitDecision` needs the
 * verdict to compute `retryAfterSeconds`. `last_ms` only ever moves FORWARD (`greatest`): a take that
 * waited for the row lock began before the one it waited for, and a `last_ms` dragged backwards hands
 * the next take a longer elapsed than really passed, which is refill the caller did not earn.
 */
export const SQL_RATE_LIMIT_TAKE = `
insert into x_rate_limit (key, tokens, capacity, refill_per_second, last_ms, spent)
values (
  $1,
  case when $2::double precision >= $4::double precision
       then $2::double precision - $4::double precision
       else $2::double precision end,
  $2::double precision, $3::double precision, ${at('$5')},
  $2::double precision >= $4::double precision
)
on conflict (key) do update
   set tokens = case
         when ${REFILLED} >= $4::double precision
         then ${REFILLED} - $4::double precision
         else ${REFILLED} end,
       capacity          = $2::double precision,
       refill_per_second = $3::double precision,
       last_ms           = case when ${stampedAhead('excluded.last_ms')} then excluded.last_ms
                                else greatest(x_rate_limit.last_ms, excluded.last_ms) end,
       spent             = ${REFILLED} >= $4::double precision
returning tokens, spent
`;

export const SQL_RATE_LIMIT_RESET = 'delete from x_rate_limit where key = $1';

/**
 * The peek's first line, and what keeps it off a standby. The table is UNLOGGED, and a hot standby
 * refuses to read one (`0A000`), so inside a `withReplicaReads` scope over a routed client — the
 * executor an app writes as `db().query(…)` — a plain read here was a 500 on every signed-in page.
 * `isPlainRead` (`@ultimat3/db`) offers a replica only a statement whose first word is a read verb
 * and that names no write word anywhere: this comment fails both, so the routed client answers it
 * from the primary. Pinned by `rate-limit-postgres-primary.test.ts`, which goes red if either half
 * of that rule ever changes. The other three statements are writes, which no replica is offered.
 */
const PRIMARY_ONLY =
  '/* primary only: x_rate_limit is unlogged and a standby cannot read it, so this is routed as an update is */';

/**
 * `peek`: a plain read, never the upsert — it runs on every request to a required route, and a
 * write there was a row lock and a WAL record per signed-in page. The refill is computed in JS
 * from the row by `refilledTokens`, the memory store's own arithmetic; no row means full.
 */
export const SQL_RATE_LIMIT_PEEK = `${PRIMARY_ONLY}
select tokens, last_ms, ${DATABASE_MS} as at_ms from x_rate_limit where key = $1`;

/** How far behind the database's a 33.2 pod's clock may be before a purge resets the callers it refuses. */
const OLD_ROW_GRACE_MS = 86_400_000;

/**
 * The memory store's forget rule, in SQL: a bucket back at capacity answers exactly as a missing
 * one, so dropping it changes no decision. A bucket that never refills
 * (`refill_per_second <= 0`) is never forgotten, exactly as the memory store's `Infinity` forget
 * instant says.
 *
 * `$1` is the takes' `$5`: the caller's `nowMs`, or null for the database's clock, and always the SAME
 * one. A purge on another clock computes a refill out of the offset between the two, and deletes
 * every bucket a throttled caller is sitting in, which is a free reset. Measured: the framework's own
 * test preload freezes the clock at 2026-01-01, the server said 2026-08-22, and a purge on the
 * server's dropped a bucket holding 0 of 4 tokens.
 *
 * A row of 33.2's (no `SHARED_BUCKET`) goes by refill alone, however far ahead it is stamped: that
 * pod's clock wrote it and still reads it, and the row is what refuses its caller. Behind this clock it
 * reads as refilled the moment it is spent, so it stays a day longer. It goes once the time it is
 * stamped with has come and it has refilled since; nothing reads it after the last old pod.
 */
export const SQL_RATE_LIMIT_PURGE = `
delete from x_rate_limit
 where refill_per_second > 0
   and ((key like '${SHARED_BUCKET}%' and ${stampedAhead(at('$1'))})
        or tokens
           + greatest(0, ${at('$1')} - last_ms
               - case when key like '${SHARED_BUCKET}%' then 0 else ${OLD_ROW_GRACE_MS} end
             )::double precision / 1000 * refill_per_second >= capacity)
`;

interface PeekRow {
  /** `double precision` / `bigint`, which some clients hand back as strings. */
  readonly tokens: number | string;
  readonly last_ms: number | string;
  /** The database's own instant for this read. */
  readonly at_ms: number | string;
}

interface TakeRow {
  /** `double precision`, which some clients hand back as a string. */
  readonly tokens: number | string;
  /** `boolean`, which a text-mode client hands back as `'t'`. */
  readonly spent: boolean | string;
}

export interface PostgresRateLimitStoreOptions {
  readonly executor: PgExecutor;
  /**
   * How long one `take` or `peek` may wait for the database before this decision degrades to the
   * pod's memory. Default `RATE_LIMIT_STORE_DEADLINE_MS` (250), measured in
   * `rate-limit-store-deadline.ts`. The pool's own bound is the app's work's; this one is the limiter's.
   */
  readonly deadlineMs?: number | undefined;
  /** Injection seam for that deadline; production passes none. */
  readonly schedule?: Scheduler | undefined;
  /**
   * Whose clock refills a bucket. `'store'`, the database's: the one clock every replica shares, so a
   * pod with a wrong one neither stops a refill nor grants one. `'caller'`, the `nowMs` handed in,
   * which a suite freezes and steps. Default `'caller'` under `test`, `'store'` everywhere else.
   */
  readonly timeFrom?: RateLimitTime | undefined;
}

export interface PostgresRateLimitStore extends RateLimitStore {
  readonly scope: RateLimitScope;
  /**
   * Delete every bucket that has refilled to capacity, and answer how many. The table is the one
   * part of this store that does not bound itself — Postgres forgets nothing on its own, and the
   * key falls back to the connection address, so a scan rotating through IPv6 /64s mints a row
   * per request. An app runs this from a `task` on whatever cadence its traffic deserves.
   *
   * Measured on the clock the takes are (`timeFrom`). `nowMs` is `ctx.now().getTime()` in a task: read
   * where that is the caller's, and required so that a suite which froze its clock cannot forget it.
   */
  purgeExpired(nowMs: number): Promise<number>;
}

/**
 * **The boot installs it** over the pool it opened (`x dev`, `x serve`); an app names another
 * store, or this one over another executor, in one place:
 *
 * ```ts
 * // apps/web/runtime.ts — what PROVIDES it
 * const client = db();
 * export const runtime = {
 *   rateLimitStore: postgresRateLimitStore({
 *     executor: { query: (text, values) => client.query({ text, values }) },
 *   }),
 * };
 * ```
 *
 * `assertRateLimitScope` compares the two once, inside `httpPipeline`, and a `'shared'`
 * declaration over any other store is `X_RATE_LIMIT_NOT_SHARED` before the socket opens.
 */
export function postgresRateLimitStore(
  options: PostgresRateLimitStoreOptions,
): PostgresRateLimitStore {
  const exec = options.executor;
  const deadline = storeDeadline(options.deadlineMs, options.schedule);
  // Where a decision is taken while the database is unreachable (`rate-limit-degrade.ts`). Still
  // `scope: 'shared'` below: the store IS the fleet's, and the degraded window is logged, bounded
  // by the outage, and a weaker limit rather than none.
  const fallback = degradedFallback();
  const onStoreClock = (options.timeFrom ?? defaultRateLimitTime()) === 'store';
  /** What a statement binds for "now": null asks the database. */
  const instant = (nowMs: number): number | null => (onStoreClock ? null : Math.floor(nowMs));
  const degrade = <T>(error: unknown, nowMs: number, decide: () => Promise<T>): Promise<T> => {
    if (!isRateLimitStoreUnreachable(error)) throw error;
    fallback.note(error, nowMs);
    return decide();
  };

  return {
    scope: 'shared',

    async take(key, bucket, cost, nowMs): Promise<RateLimitDecision> {
      let rows: readonly TakeRow[];
      try {
        rows = await deadline.bound(
          'take',
          exec.query<TakeRow>(SQL_RATE_LIMIT_TAKE, [
            rowOf(key),
            bucket.capacity,
            bucket.refillPerSecond,
            cost,
            instant(nowMs),
          ]),
        );
      } catch (error) {
        return degrade(error, nowMs, () => fallback.store.take(key, bucket, cost, nowMs));
      }
      const row = rows[0];
      // An upsert with `returning` answers exactly one row, so none means the executor is not
      // running the statement it was handed. Refusing loudly beats inventing a decision: the
      // invented one would be "allowed", which is the limiter silently switched off.
      if (row === undefined) throw rateLimitStoreUnavailable('take');
      return rateLimitDecision(bucket, Number(row.tokens), cost, isTrue(row.spent), nowMs);
    },

    async peek(key, bucket, nowMs) {
      let rows: readonly PeekRow[];
      try {
        rows = await deadline.bound('peek', exec.query<PeekRow>(SQL_RATE_LIMIT_PEEK, [rowOf(key)]));
      } catch (error) {
        return degrade(error, nowMs, () => fallback.store.peek(key, bucket, nowMs));
      }
      const row = rows[0];
      if (row === undefined) return rateLimitPeek(bucket, bucket.capacity);
      const readAt = instant(nowMs) ?? Number(row.at_ms);
      const tokens = refilledTokens(bucket, Number(row.tokens), Number(row.last_ms), readAt);
      return rateLimitPeek(bucket, tokens);
    },

    async reset(key): Promise<void> {
      // Both places a decision for this key can come from: a key exhausted in the fallback during
      // one outage would otherwise still be denied in the NEXT one, after a reset that succeeded.
      // The fallback first, so a reset the database refuses still clears what this pod holds.
      await fallback.store.reset(key);
      await exec.query(SQL_RATE_LIMIT_RESET, [rowOf(key)]);
    },

    async purgeExpired(nowMs): Promise<number> {
      const rows = await exec.query<{ readonly key: string }>(
        `${SQL_RATE_LIMIT_PURGE} returning key`,
        [instant(nowMs)],
      );
      return rows.length;
    },
  };
}

/** A `boolean` column, read from a client that may be in text mode. */
const isTrue = (value: boolean | string): boolean => value === true || value === 't';
