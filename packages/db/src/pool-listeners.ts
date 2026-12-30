// Single responsibility: the LISTEN sessions a `postgresClient` holds beside its pool, and carrying
// them across a retired pool. `Bun.SQL` re-dials a session whose backend died, but `close()` ends it
// for good, so a retirement would leave `startQueueWake` reporting live on a session that is gone.

import {
  backoffDelay,
  type FailureStreak,
  failureStreak,
  logger,
  renderThrowable,
  type Scheduler,
  stringField,
} from '@ultimat3/core';
import type { BunSqlDriver } from './bun-sql';
import { DbError, driverError } from './errors';
import { assertListenChannel, type DbSubscription, listenUnsupported } from './listen';
import { unrefSchedule } from './pool-timer';

const REDIAL_BASE_MS = 1_000;
const REDIAL_MAX_MS = 30_000;
/** How long the driver has to establish a session itself after it lost a connection. */
export const DRIVER_REDIAL_MS = 10_000;

/** What the driver closed for being idle: every quiet pool does it, and no session ends by it. */
export const isIdleClose = (error: unknown): boolean =>
  stringField(error, 'code') === 'ERR_POSTGRES_IDLE_TIMEOUT';

type Session = Awaited<ReturnType<NonNullable<BunSqlDriver['listen']>>>;

export interface PoolListeners {
  listen(
    channel: string,
    onNotify: (payload: string) => void,
    onListening?: () => void,
  ): Promise<DbSubscription>;
  /** The pool behind every session is gone: establish each again on the current one. */
  redial(): void;
  /**
   * The pool behind every session is being replaced and still answers: establish each on the current
   * one, and end the old session only then. Left on, it would deliver every payload a second time
   * for as long as the replaced pool has work to finish.
   */
  move(): void;
  /**
   * The driver lost a connection of the pool in force, and does not say whose. It re-dials a session
   * once and then repeats `LISTEN` on that connection for good, so one that reached a demoted primary
   * is refused there until the process ends. A session that shows no life for `DRIVER_REDIAL_MS` is
   * dialled from here, each attempt a new connection, at `redial`'s pace.
   */
  lost(): void;
  /** `close()` ended every session, and the client is done with them. */
  drop(): void;
}

interface Held {
  readonly channel: string;
  readonly onNotify: (payload: string) => void;
  readonly onListening: (() => void) | undefined;
  session: Session | undefined;
  /** The session `move` is leaving, still delivering until the new one is established. */
  leaving: Session | undefined;
  /** Moved by each redial: a dial the next retirement overtook is nobody's. */
  dial: number;
  /** A connection was lost since this session was established or last heard. */
  silent: boolean;
  cancelRetry: () => void;
  ended: boolean;
  /**
   * Refused dials since this session last held, across retirements: a restart is ONE streak — one
   * line when it opens, one when a dial lands (`db.listen.redialed`, with the count), never a line
   * per attempt; a refusal with a different cause logs again, naming the one it ends.
   */
  readonly refusals: FailureStreak;
}

export function poolListeners(
  currentPool: () => Pick<BunSqlDriver, 'listen'>,
  schedule: Scheduler = unrefSchedule,
): PoolListeners {
  const held = new Set<Held>();

  /** Best-effort, the rule `releaseReserved` states: the session may be gone with its pool. */
  const end = (session: Session): Promise<void> =>
    session.unlisten().catch((error: unknown) => {
      logger.debug('db.unlisten_failed', { error: renderThrowable(error) });
    });

  const dialOn = (entry: Held): Promise<Session> => {
    const pool = currentPool();
    if (pool.listen === undefined) throw listenUnsupported('this Bun.SQL');
    return pool.listen(
      entry.channel,
      (payload) => {
        entry.silent = false;
        entry.onNotify(payload);
      },
      () => {
        entry.silent = false;
        entry.onListening?.();
      },
    );
  };

  function redialOne(entry: Held, attempt: number): void {
    // The session is gone NOW, whether or not a re-dial ever lands: `startQueueWake` un-proves the
    // wake on this cue, so the loops drop to the poll's ceiling instead of trusting a dead session.
    // Once per retirement, not per refused attempt: each cue sends a probe.
    if (attempt === 1) entry.onListening?.();
    entry.dial += 1;
    const dial = entry.dial;
    const overtaken = (): boolean => entry.ended || dial !== entry.dial;
    entry.cancelRetry();
    entry.session = undefined;
    // `async` so a pool that cannot be built (`currentPool` throws) lands in the retry too.
    void (async () => dialOn(entry))().then(
      (session) => {
        if (overtaken()) {
          void end(session);
          return;
        }
        entry.session = session;
        entry.refusals.passed();
        const { leaving } = entry;
        entry.leaving = undefined;
        if (leaving !== undefined) void end(leaving);
      },
      (error: unknown) => {
        if (overtaken()) return;
        entry.refusals.failed(error, { attempt });
        // Equal jitter: a fleet that lost its database together must not re-dial it together.
        const wait = backoffDelay({
          attempt,
          base: REDIAL_BASE_MS,
          max: REDIAL_MAX_MS,
          jitter: 'equal',
        });
        entry.cancelRetry = schedule(() => redialOne(entry, attempt + 1), wait);
      },
    );
  }

  let watching: (() => void) | undefined;

  /**
   * Every session, not the silent ones: one driver holds them on ONE connection, and dials another
   * only when the last of them has ended.
   */
  async function takeOver(): Promise<void> {
    const sessions = [...held].flatMap(({ session }) => (session === undefined ? [] : [session]));
    for (const entry of held) entry.session = undefined;
    await Promise.all(sessions.map(end));
    for (const entry of held) redialOne(entry, 1);
  }

  return {
    async listen(channel, onNotify, onListening) {
      assertListenChannel(channel);
      const entry: Held = {
        channel,
        onNotify,
        onListening,
        session: undefined,
        leaving: undefined,
        dial: 0,
        silent: false,
        cancelRetry: () => undefined,
        ended: false,
        refusals: failureStreak({
          event: 'db.listen.redial_failed',
          recoveredEvent: 'db.listen.redialed',
          level: 'warn',
          fields: { channel },
        }),
      };
      held.add(entry);
      try {
        // The driver's own session, never a pin out of the pool: a reserved connection holds the
        // LISTEN and surfaces no notification, and it would cost the pool a slot for good.
        const session = await dialOn(entry);
        if (entry.dial === 0 && !entry.ended) entry.session = session;
        else void end(session);
      } catch (error) {
        // A retirement mid-dial already took this subscription over: its redial is the answer.
        if (entry.dial === 0) {
          held.delete(entry);
          if (error instanceof DbError) throw error;
          throw driverError(`LISTEN ${channel}`, error);
        }
      }
      let ended: Promise<void> | undefined;
      return {
        unlisten: () => {
          ended ??= (async () => {
            entry.ended = true;
            entry.cancelRetry();
            held.delete(entry);
            for (const session of [entry.session, entry.leaving]) {
              if (session !== undefined) await end(session);
            }
          })();
          return ended;
        },
      };
    },
    redial() {
      for (const entry of held) redialOne(entry, 1);
    },
    move() {
      for (const entry of held) {
        entry.leaving ??= entry.session;
        redialOne(entry, 1);
      }
    },
    lost() {
      // With no session yet, the dial under way is this file's own and has its own retry.
      const listening = [...held].filter(({ session }) => session !== undefined);
      if (listening.length === 0) return;
      for (const entry of listening) entry.silent = true;
      watching ??= schedule(() => {
        watching = undefined;
        const silent = [...held].some((entry) => entry.silent && entry.session !== undefined);
        if (silent) void takeOver();
      }, DRIVER_REDIAL_MS);
    },
    drop() {
      watching?.();
      watching = undefined;
      for (const entry of held) {
        entry.ended = true;
        entry.cancelRetry();
      }
      held.clear();
    },
  };
}
