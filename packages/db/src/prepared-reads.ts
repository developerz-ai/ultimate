// Single responsibility: one framed read in ONE round trip. The pool's statements are unnamed, and
// `Bun.SQL` waits for the answer to each before it sends the next, so `BEGIN` with row security's
// settings, the read and `COMMIT` are three. On a connection that prepares it sends all of them in
// one flush, every value bound. These reads have a few such connections, out of the pool's `max`.

import {
  callerStack,
  logger,
  type Role,
  renderThrowable,
  type Scheduler,
  stringField,
} from '@ultimat3/core';
import { encodeBoundParameters } from './bound-parameters';
import { type BunSqlDriver, type BunSqlReserved, releaseReserved } from './bun-sql';
import { DbError, driverError } from './errors';
import { type LocalSettings, settingsSql } from './local-settings';
import { paced } from './pool-failover';
import type { PoolDemand } from './pool-gauge';
import type { PoolProfile } from './pool-profile';
import { reserveWithin } from './pool-reserve';
import { closeRetiredPool } from './pool-retire';
import { poolSweep } from './pool-sweep';
import { raw, type SqlFragment, sql } from './sql';
import { sqlState } from './sqlstate';
import { statementExcerpt } from './statement-excerpt';
import { affectedBy, rowsOf } from './statement-funnel';
import { shownOf } from './statement-shown';
import { traceStatement } from './statement-span';
import { refuseAbandoned } from './transaction-guard';

/** The roles that answer people. A worker's pool is exactly its job slots and what runs beside them. */
const SPLIT_ROLES: ReadonlySet<Role> = new Set(['web', 'sync']);
/** A pool smaller than this is not split: a pin and the statements beside it need what there is. */
const SPLIT_FROM_MAX = 8;

/** How many of a pool's `max` connections are kept for these reads: a quarter, or none. */
export const preparedShare = (role: Role, max: number): number =>
  SPLIT_ROLES.has(role) && max >= SPLIT_FROM_MAX ? Math.floor(max / 4) : 0;

/**
 * Texts one client prepares. The server holds a named statement for the connection's life, and
 * nothing here drops one.
 */
export const PREPARED_TEXTS_MAX = 200;

/**
 * A text's first use on a connection is parsed and described first: measured 2026-12-25 on Bun
 * 1.5.0, seven round trips where three messages take three. Each later use saves two, so a text goes
 * this way once it was read this often for each connection, and a quiet app keeps what it had.
 */
export const WARM_READS_PER_CONNECTION = 2;

export interface PreparedReadsOptions {
  /** How many of these connections there may be: `preparedShare`. */
  readonly connections: number;
  /** Opens a pool that prepares, of at most `connections`. */
  readonly open: () => BunSqlDriver;
  readonly demand: PoolDemand;
  readonly profile: PoolProfile;
  /** Past this an unanswered read retires these connections; 0 is no bound. */
  readonly deadlineMs: number;
  readonly schedule?: Scheduler | undefined;
  /**
   * A read was answered by a standby. At most once per `MOVE_OFF_EVERY_MS`. `leave` moves off the
   * connections that met it, however late it is called, and is `false` once others took their place.
   */
  readonly onStandby?: ((leave: () => boolean) => void) | undefined;
}

export interface FramedReads {
  /**
   * `fragment`, read in a `READ ONLY` transaction of its own under `settings`, or `inThree()`: the
   * same read in the usual three messages. That one runs when no connection is free (this never
   * waits for one), when the text is not warm, and when a migration changed what a prepared
   * statement answers.
   */
  readFramed<T>(
    settings: LocalSettings,
    fragment: SqlFragment,
    inThree: () => Promise<readonly T[]>,
  ): Promise<readonly T[]>;
}

export interface PreparedReads extends FramedReads {
  /** The pool beside this one met a demoted primary: the next read opens new connections. */
  moveOff(): void;
  /** Lets the reads in flight finish, for at most the profile's `drainTimeoutMs`. Never rejects. */
  close(): Promise<void>;
}

/** A pinned connection as a tag: only so is a text without values sent with the others. */
type Flushing = BunSqlReserved & ((strings: TemplateStringsArray) => Promise<unknown>);

const asTemplate = (text: string): TemplateStringsArray =>
  Object.defineProperty([text], 'raw', { value: [text] }) as unknown as TemplateStringsArray;

/**
 * A plan for this read's own values, set with the tenant. Postgres may otherwise keep one plan for
 * all after five runs, and one tenant's best plan can be another's worst. Unnamed statements never do.
 */
const PLANNED_EACH_TIME: LocalSettings = { plan_cache_mode: 'force_custom_plan' };

/**
 * The refusal of a prepared `select *` after a migration, by the routine that raises it. It comes
 * before the statement runs, in a transaction the server holds to reading, so it is safe to repeat.
 * `0A000` alone is every feature Postgres does not support, raised while a statement runs too.
 */
const planChanged = (error: unknown): boolean =>
  error instanceof DbError &&
  sqlState(error) === '0A000' &&
  stringField(error.sourceError, 'routine') === 'RevalidateCachedQuery';

/**
 * Asked in the settings' own statement, so it is no message more: a standby refuses no read, and
 * nothing else says that these connections stayed on a demoted primary. Measured 2026-12-30 over
 * 20,000 flushes a side: p50 718 µs with it and 719 µs without.
 */
const ON_STANDBY = raw('pg_is_in_recovery() as standby');
const isOnStandby = (answer: unknown): boolean =>
  rowsOf<{ readonly standby?: unknown }>(answer)[0]?.standby === true;

/** Two statements in one text have no prepared form. A `;` in a literal costs a read this way. */
const isOneStatement = (fragment: SqlFragment): boolean =>
  fragment.values.length > 0 || !fragment.text.includes(';');

export function preparedReads(options: PreparedReadsOptions): PreparedReads {
  const { profile } = options;
  const warmAfter = WARM_READS_PER_CONNECTION * options.connections;
  let pool: BunSqlDriver | undefined;
  /** What `leave` let go of, with reads still under way: `close` waits for those too. */
  const leaving = new Set<Promise<void>>();
  let out = 0;
  let lastReadAt = 0;
  const warming = new Map<string, number>();
  const prepared = new Set<string>();
  const mayAsk = paced();

  function forget(): void {
    warming.clear();
    prepared.clear();
  }

  /** The driver closes no single connection: one in an unknown state goes with its pool. */
  function drop(gone: BunSqlDriver, statement: string): void {
    if (pool !== gone) return;
    pool = undefined;
    forget();
    logger.warn('db.prepared_reads_retired', { statement });
    void closeRetiredPool(gone);
  }

  /** Alive, unlike a pool that missed: the reads it already sent get the role's drain to finish. */
  function leave(gone: BunSqlDriver): boolean {
    if (pool !== gone) return false;
    pool = undefined;
    forget();
    const drained = closeRetiredPool(gone, (profile.drainTimeoutMs || 1_000) / 1000).finally(() =>
      leaving.delete(drained),
    );
    leaving.add(drained);
    return true;
  }

  const sweep =
    options.deadlineMs === 0
      ? undefined
      : poolSweep<BunSqlDriver>({
          deadlineMs: options.deadlineMs,
          onMiss: drop,
          schedule: options.schedule,
        });

  function isWarm(text: string): boolean {
    const now = performance.now();
    // The driver closed what was idle that long, and the prepared statements went with it.
    if (profile.idleTimeoutMs > 0 && now - lastReadAt > profile.idleTimeoutMs) forget();
    lastReadAt = now;
    if (prepared.has(text)) return true;
    if (prepared.size >= PREPARED_TEXTS_MAX) return false;
    const reads = (warming.get(text) ?? 0) + 1;
    if (reads <= warmAfter) {
      if (warming.size >= PREPARED_TEXTS_MAX) warming.clear();
      warming.set(text, reads);
      return false;
    }
    warming.delete(text);
    prepared.add(text);
    return true;
  }

  /** The whole transaction, sent before the first answer is back. `allSettled` sends in order. */
  async function flush(
    on: BunSqlDriver,
    pin: Flushing,
    set: SqlFragment,
    text: string,
    values: readonly unknown[],
  ): Promise<unknown> {
    const answers = await Promise.allSettled([
      pin(asTemplate('BEGIN READ ONLY')),
      pin.unsafe(set.text, set.values),
      values.length === 0 ? pin(asTemplate(text)) : pin.unsafe(text, values),
      pin(asTemplate('COMMIT')),
    ]);
    const [, settled, read, commit] = answers;
    if (settled.status === 'fulfilled' && isOnStandby(settled.value) && mayAsk()) {
      options.onStandby?.(() => leave(on));
    }
    const tag = commit.status === 'fulfilled' ? stringField(commit.value, 'command') : undefined;
    // Ended one way or the other, so the next read finds no tenant on it. Anything else is unknown.
    if (tag === 'COMMIT' || tag === 'ROLLBACK') releaseReserved(pin);
    else drop(on, statementExcerpt(text));
    const refused = answers.find((answer) => answer.status === 'rejected');
    if (refused !== undefined) throw driverError(statementExcerpt(text), refused.reason);
    return read.status === 'fulfilled' ? read.value : undefined;
  }

  /** The rows, or `undefined` for a read that has to go in three messages. */
  async function attempt<T>(
    settings: LocalSettings,
    fragment: SqlFragment,
    stack: string | undefined,
  ): Promise<readonly T[] | undefined> {
    const values = encodeBoundParameters(fragment.values);
    pool ??= options.open();
    const on = pool;
    let pin: Flushing;
    try {
      pin = (await reserveWithin(on, profile)) as Flushing;
    } catch (error) {
      if (error instanceof DbError) throw error;
      // Nothing was sent. The other connections may still answer, and say so themselves if not.
      logger.debug('db.prepared_read_unavailable', { error: renderThrowable(error) });
      return undefined;
    }
    try {
      const sending = traceStatement(
        fragment,
        () =>
          flush(
            on,
            pin,
            sql`${settingsSql({ ...settings, ...PLANNED_EACH_TIME })}, ${ON_STANDBY}`,
            fragment.text,
            values,
          ),
        affectedBy,
        stack,
      );
      return rowsOf<T>(
        await (sweep === undefined ? sending : sweep.track(on, shownOf(fragment).text, sending)),
      );
    } catch (error) {
      if (planChanged(error)) return undefined;
      throw error;
    }
  }

  async function readFramed<T>(
    settings: LocalSettings,
    fragment: SqlFragment,
    inThree: () => Promise<readonly T[]>,
  ): Promise<readonly T[]> {
    if (!isOneStatement(fragment) || !isWarm(fragment.text)) return inThree();
    if (out >= options.connections) return inThree();
    refuseAbandoned();
    out += 1;
    options.demand.enter();
    let rows: readonly T[] | undefined;
    try {
      rows = await attempt<T>(settings, fragment, callerStack());
    } finally {
      out -= 1;
      options.demand.leave();
    }
    if (rows === undefined) return inThree();
    // As before a COMMIT: whoever asked may be gone, or its deadline past.
    refuseAbandoned();
    return rows;
  }

  return {
    readFramed,
    moveOff() {
      if (pool !== undefined) leave(pool);
    },
    async close() {
      const closing = pool;
      pool = undefined;
      forget();
      options.demand.close();
      const { drainTimeoutMs } = profile;
      try {
        await closing?.close(drainTimeoutMs === 0 ? undefined : { timeout: drainTimeoutMs / 1000 });
      } catch (error) {
        logger.warn('db.prepared_reads_close_failed', { error: renderThrowable(error) });
      }
      // Each has a bound of its own, which began before this one and is no longer.
      await Promise.all(leaving);
    },
  };
}
