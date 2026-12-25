// The shared credential limiter: one Postgres table, so N replicas count one spray once and a
// lockout one pod established is visible to the rest. Without it `rateLimit.scope: 'shared'` is a
// declaration nothing can satisfy, while `x new` scaffolds `replicas: 2` — which is
// `maxAttempts × 2` guesses per account.
import type { Clock, PgExecutor } from '@ultimat3/core';
import { accountLocked, authWriteFailed } from './errors';
import type { AuthLimiter, AuthRateLimitPolicy, AuthReservation } from './rate-limit';
import { AUTH_CLOCK_SLACK_MS, type AuthTimeFrom, defaultAuthTimeFrom } from './store-clock';

/**
 * The database's clock in the unit this table keeps. `statement_timestamp()`: one value however often
 * a statement reads it, where `now()` is when an enclosing transaction began.
 */
const DATABASE_MS = '(extract(epoch from statement_timestamp()) * 1000)::bigint';

/**
 * The instant a statement judges by: the caller's when it binds one, else the database's own. Every
 * replica writes one row, and a replica an hour ahead locked an account for that hour more.
 */
const instant = (parameter: string): string => `coalesce(${parameter}::bigint, ${DATABASE_MS})`;

/**
 * Further ahead than this, an instant was stamped by a wrong clock: a replica of the release before,
 * or a clock set back since. When it really was is not known, so it counts as NOW: never as missing,
 * which would hand whoever is guessing a fresh allowance, and never as what it says, which keeps the
 * owner out until then.
 */
const SLACK = AUTH_CLOCK_SLACK_MS;

const NOW = instant('$2');

/**
 * The attempts still inside the window, read off the row as it is AFTER its lock is taken. It is
 * repeated in the statement below rather than computed once in a CTE, and the repetition is
 * required: only a direct `x_auth_lockouts.<column>` reference inside `on conflict do update` sees
 * what a concurrent take just committed. `$3` windowMs.
 */
const LIVE =
  `array(select case when at_ms > ${NOW} + ${SLACK} then ${NOW} else at_ms end ` +
  `from unnest(x_auth_lockouts.attempts_ms) as at_ms where at_ms > ${NOW} - $3::bigint)`;

const LOCKED = `x_auth_lockouts.locked_until_ms > ${NOW}`;

/** Later than a lockout begun this instant would end: no right clock wrote it. `$4` lockoutMs. */
const LOCKED_AHEAD = `x_auth_lockouts.locked_until_ms > ${NOW} + $4::bigint + ${SLACK}`;

/**
 * `$1` key, `$2` nowMs or null for the database's, `$3` windowMs, `$4` lockoutMs, `$5` maxAttempts:
 * the reservation, in ONE statement: decide and count together, so N concurrent takes are admitted
 * one at a time.
 *
 * A locked key is left untouched and answers `admitted = false`. Otherwise the attempt joins the
 * window and, if it fills it, starts the lockout. `admitted` is persisted because `returning`
 * cannot see the row as it was: the verdict has to be a column the statement wrote.
 *
 * A live lockout is never rewritten, so nothing arriving during one can shorten it, but for one no
 * right clock wrote: the first take that meets it is refused and makes it one lockout from there.
 * Inside a caller's own transaction the row lock is held to that commit, which is what serialises two
 * outer transactions; `auth.ts` takes account → ip → org in that fixed order, so two sign-ins cannot
 * hold two of these rows in opposite orders.
 */
export const SQL_AUTH_TAKE = `
insert into x_auth_lockouts (key, attempts_ms, locked_until_ms, admitted)
values (
  $1,
  array[${NOW}],
  case when 1 >= $5::bigint then ${NOW} + $4::bigint else 0 end,
  true
)
on conflict (key) do update
   set attempts_ms = case when ${LOCKED_AHEAD} then ${LIVE}
                          when ${LOCKED} then x_auth_lockouts.attempts_ms
                          else ${LIVE} || ${NOW} end,
       locked_until_ms = case
         when ${LOCKED_AHEAD} then ${NOW} + $4::bigint
         when ${LOCKED} then x_auth_lockouts.locked_until_ms
         when cardinality(${LIVE}) + 1 >= $5::bigint then ${NOW} + $4::bigint
         else 0 end,
       admitted = not (${LOCKED})
returning admitted, locked_until_ms, ${NOW} as at_ms
`;

/** The window with the first entry equal to `$2` taken out — one reservation, never every equal one. */
const WITHOUT =
  '(attempts_ms[:array_position(attempts_ms, $2::bigint) - 1] || ' +
  'attempts_ms[array_position(attempts_ms, $2::bigint) + 1:])';

/**
 * `$1` key, `$2` the reservation's `atMs`, `$3` nowMs or null, `$4` windowMs, `$5` maxAttempts.
 *
 * Gives ONE attempt back, and lifts the lockout when what is left no longer fills the window — a
 * lockout the refunded attempt itself completed. A reservation that is no longer in the row (the
 * key was cleared, or purged) matches nothing and changes nothing.
 */
export const SQL_AUTH_REFUND = `
update x_auth_lockouts
   set attempts_ms = ${WITHOUT},
       locked_until_ms = case
         when (select count(*) from unnest(${WITHOUT}) as at_ms
                where at_ms > ${instant('$3')} - $4::bigint) < $5::bigint then 0
         else locked_until_ms end
 where key = $1 and array_position(attempts_ms, $2::bigint) is not null
`;

/**
 * `$2` nowMs or null, `$3` lockoutMs. An expired lockout answers exactly as a missing one, and one
 * from the future as what the next take will make of it.
 */
export const SQL_AUTH_LOCKED_UNTIL = `
select case when locked_until_ms > ${NOW} + $3::bigint + ${SLACK} then ${NOW} + $3::bigint
            else locked_until_ms end as locked_until_ms
  from x_auth_lockouts where key = $1 and locked_until_ms > ${NOW}
`;

/** A success clears the window AND the lockout: they are one row, so they go together. */
export const SQL_AUTH_FORGET_KEY = 'delete from x_auth_lockouts where key = $1';

export const SQL_AUTH_RESET = 'delete from x_auth_lockouts';

/**
 * `$1` nowMs or null, `$2` windowMs: always the clock the takes were stamped by. A purge measuring
 * against another deletes rows by the offset between the two: attempts that are still inside the
 * window, and lockouts that are still live. The second one hands a sprayer its account back, and so
 * would dropping a row from the future: it stays until a take has made it one of now.
 */
export const SQL_AUTH_PURGE = `
with dropped as (
  delete from x_auth_lockouts
   where locked_until_ms <= ${instant('$1')}
     and not exists (
       select 1 from unnest(attempts_ms) as at_ms where at_ms > ${instant('$1')} - $2::bigint
     )
  returning key
)
select count(*) as removed from dropped
`;

export interface PostgresAuthLimiterOptions {
  readonly executor: PgExecutor;
  /** The clock of `timeFrom: 'caller'`. Never `Date.now()` in this package. */
  readonly clock: Clock;
  /**
   * Whose clock times an attempt and a lockout. `'store'`, the database's: the one clock every replica
   * shares, so a pod with a wrong one neither lengthens a lockout nor forgets an attempt. `'caller'`,
   * `clock`, which a suite freezes and steps. Default `'caller'` under `test`, else `'store'`.
   */
  readonly timeFrom?: AuthTimeFrom | undefined;
  /**
   * The limits to enforce. `defineAuth` compares what this limiter REPORTS against what the app
   * declared, so the two must be the same object — `postgresAuthLimiter({ policy: auth.rateLimit })`
   * for the account and IP buckets, and `orgRateLimit(policy)` for the tenant one.
   */
  readonly policy: AuthRateLimitPolicy;
}

export interface PostgresAuthLimiter extends AuthLimiter {
  /**
   * Drop every key whose window has emptied and whose lockout has expired, and answer how many
   * rows went. The table does not bound itself — `ipKey` mints one key per source address, so a
   * spray from an IPv6 /64 is a row per attempt — and Postgres forgets nothing on its own. An app runs this
   * from a `task`; a row this deletes answers exactly as a missing one, so it changes no decision.
   */
  purgeExpired(): Promise<number>;
}

interface LockRow {
  /** `bigint`, which every Postgres client hands back as a string. */
  readonly locked_until_ms: number | string;
}

interface TakeRow extends LockRow {
  readonly admitted: boolean;
  /** The instant the take was judged by, and what it was stored as. */
  readonly at_ms: number | string;
}

/**
 * **Install it at `defineAuth`, beside the declaration it satisfies.** Two limiters, one table:
 * the keys are prefixed (`account:`, `ip:`, `org:`) and every limit travels as a parameter, so
 * the tenant bucket's wider allowance cannot leak into the account bucket's.
 *
 * ```ts
 * const client = db();
 * const executor = { query: (text, values) => client.query({ text, values }) };
 * const rateLimit = { ...DEFAULT_AUTH_RATE_LIMIT, scope: 'shared' } as const;
 * defineAuth({
 *   rateLimit,
 *   limiter: postgresAuthLimiter({ executor, clock, policy: rateLimit }),
 *   orgLimiter: postgresAuthLimiter({ executor, clock, policy: orgRateLimit(rateLimit) }),
 * });
 * ```
 */
export function postgresAuthLimiter(options: PostgresAuthLimiterOptions): PostgresAuthLimiter {
  const exec = options.executor;
  const clock = options.clock;
  const policy = options.policy;
  const onStoreClock = (options.timeFrom ?? defaultAuthTimeFrom()) === 'store';
  /** What a statement binds for "now": null asks the database. */
  const nowMs = (): number | null => (onStoreClock ? null : clock.now().getTime());

  const lockedUntilMs = async (key: string): Promise<number | null> => {
    const rows = await exec.query<LockRow>(SQL_AUTH_LOCKED_UNTIL, [key, nowMs(), policy.lockoutMs]);
    const row = rows[0];
    return row === undefined ? null : Number(row.locked_until_ms);
  };

  return {
    // `maxKeys` is dropped, not passed through: it bounds ONE process' table, and reporting a
    // bound this limiter does not enforce is the thing `assertAuthLimiterPolicy` exists to catch.
    policy: { ...policy, maxKeys: undefined, scope: 'shared' },

    async reserve(key): Promise<AuthReservation> {
      const now = nowMs();
      const rows = await exec.query<TakeRow>(SQL_AUTH_TAKE, [
        key,
        now,
        policy.windowMs,
        policy.lockoutMs,
        policy.maxAttempts,
      ]);
      const row = rows[0];
      // No row is no verdict, and no verdict is not an admission: an executor that answered
      // nothing must not be read as "allowed" on the credential path.
      if (row === undefined) throw authWriteFailed('reserve', 'x_auth_lockouts');
      const at = now ?? Number(row.at_ms);
      if (row.admitted !== true) {
        throw accountLocked(key, Math.ceil((Number(row.locked_until_ms) - at) / 1000));
      }
      return { key, atMs: at };
    },

    async refund(reservation): Promise<void> {
      await exec.query(SQL_AUTH_REFUND, [
        reservation.key,
        reservation.atMs,
        nowMs(),
        policy.windowMs,
        policy.maxAttempts,
      ]);
    },

    async recordSuccess(key): Promise<void> {
      await exec.query(SQL_AUTH_FORGET_KEY, [key]);
    },

    async lockedUntil(key): Promise<Date | null> {
      const until = await lockedUntilMs(key);
      return until === null ? null : new Date(until);
    },

    async reset(): Promise<void> {
      await exec.query(SQL_AUTH_RESET, []);
    },

    async purgeExpired(): Promise<number> {
      const rows = await exec.query<{ readonly removed: number | string }>(SQL_AUTH_PURGE, [
        nowMs(),
        policy.windowMs,
      ]);
      return Number(rows[0]?.removed ?? 0);
    },
  };
}
