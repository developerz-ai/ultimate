// Single responsibility: the LISTEN sessions a `postgresClient` holds beside its pool, and carrying
// them across a retired pool. `Bun.SQL` re-dials a session whose backend died, but `close()` ends it
// for good, so a retirement would leave `startQueueWake` reporting live on a session that is gone.
// Nor does it notice a peer that vanished without a word: that is asked from here (`listen-look.ts`).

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
import { listenLook } from './listen-look';
import { listenProof, PROOF_MS } from './listen-proof';
import { unrefSchedule } from './pool-timer';
import type { SqlFragment } from './sql';

const REDIAL_BASE_MS = 1_000;
const REDIAL_MAX_MS = 30_000;
/** How long the driver has to establish a session itself after it lost a connection. */
export const DRIVER_REDIAL_MS = 10_000;

/**
 * How long the sessions of a silent connection have to end. Measured on Bun 1.5.0: they end at once,
 * unless one is still being dialled on it, and then none does until the kernel gives the peer up.
 */
export const END_MS = 1_000;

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
   * is refused there until the process ends. Sessions that show no life for `DRIVER_REDIAL_MS`, a
   * notification of this client's own among it (`listen-proof.ts`), are dialled from here, each
   * attempt a new connection, at `redial`'s pace. A quiet one that hears it is left as it is.
   * A look (`used`) that nothing answered takes the same way.
   */
  lost(): void;
  /**
   * The client sends a statement of its own. Once a session stands that it can prove, one a minute has a
   * look behind it: whether any notification came since the last, and, where none did, as for a loss.
   */
  used(): void;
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
  /** Moved by each redial. Whoever awaits for an entry may act on it only while this is the same. */
  dial: number;
  /** A connection was lost since this session was established or last heard. */
  silent: boolean;
  /** Told when a session stands, whichever dial it came from: what `listen` waits for. */
  established: () => void;
  cancelRetry: () => void;
  ended: boolean;
  /**
   * Refused dials since this session last held, across retirements: a restart is ONE streak — one
   * line when it opens, one when a dial lands (`db.listen.redialed`, with the count), never a line
   * per attempt; a refusal with a different cause logs again, naming the one it ends.
   */
  readonly refusals: Pick<FailureStreak, 'passed' | 'failed'>;
}

const heldFor = (
  channel: string,
  onNotify: Held['onNotify'],
  onListening: Held['onListening'],
  refusals: Held['refusals'],
): Held => ({
  channel,
  onNotify,
  onListening,
  session: undefined,
  leaving: undefined,
  dial: 0,
  silent: false,
  established: () => undefined,
  cancelRetry: () => undefined,
  ended: false,
  refusals,
});

/**
 * Whether `entry` is still the asker's when its answer is in: neither ended nor dialled again by
 * another. Not so, the session it holds by then is somebody else's, and one just opened is nobody's.
 */
const claim = (entry: Held): (() => boolean) => {
  const { dial } = entry;
  return () => !entry.ended && entry.dial === dial;
};

/** The proof's own session is nobody's subscription: what it met is told by the others' lines. */
const UNTOLD: Held['refusals'] = { passed: () => undefined, failed: () => false };

/**
 * `send` runs a statement on the pool. Without it no quiet session is proven, and a loss dials it
 * again. `replacePool` puts another pool in force and calls `move`: the only way off a connection
 * the driver does not let go of, for it dials no second one while a session is left on the first.
 */
export function poolListeners(
  currentPool: () => Pick<BunSqlDriver, 'listen'>,
  schedule: Scheduler = unrefSchedule,
  send?: (statement: SqlFragment) => Promise<unknown>,
  replacePool?: () => void,
): PoolListeners {
  const held = new Set<Held>();
  const proof = send === undefined ? undefined : listenProof(send, schedule);
  /** The proof's session: held with the others, so it moves, ends and is dialled where they are. */
  let proving: Held | undefined;
  // One that is being judged already is not asked about a second time.
  const look = listenLook(schedule, () => {
    if (watching === undefined) lost();
  });

  /** Best-effort, the rule `releaseReserved` states: the session may be gone with its pool. */
  const end = (session: Session): Promise<void> =>
    session.unlisten().catch((error: unknown) => {
      logger.debug('db.unlisten_failed', { error: renderThrowable(error) });
    });

  const dialOn = async (entry: Held): Promise<Session> => {
    const pool = currentPool();
    if (pool.listen === undefined) throw listenUnsupported('this Bun.SQL');
    const isMine = claim(entry);
    let session: Session | undefined;
    // A connection that was given up can come back with all it missed, which its successor heard too.
    const isHeard = (): boolean =>
      isMine() || (!entry.ended && session !== undefined && session === entry.leaving);
    session = await pool.listen(
      entry.channel,
      (payload) => {
        if (!isHeard()) return;
        entry.silent = false;
        if (entry !== proving) look.heard();
        entry.onNotify(payload);
      },
      () => {
        if (!isHeard()) return;
        entry.silent = false;
        entry.onListening?.();
      },
    );
    return session;
  };

  function redialOne(entry: Held, attempt: number): void {
    // The session is gone NOW, whether or not a re-dial ever lands: `startQueueWake` un-proves the
    // wake on this cue, so the loops drop to the poll's ceiling instead of trusting a dead session.
    // Once per retirement, not per refused attempt: each cue sends a probe.
    if (attempt === 1) entry.onListening?.();
    entry.dial += 1;
    const isMine = claim(entry);
    entry.cancelRetry();
    entry.session = undefined;
    // `dialOn` is `async`, so a pool that cannot be built (`currentPool` throws) is retried too.
    void dialOn(entry).then(
      (session) => install(entry, session, isMine()),
      (error: unknown) => {
        if (!isMine()) return;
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

  /** The one place a session becomes an entry's, so a caller's first is proven however it was dialled. */
  function install(entry: Held, session: Session, isMine: boolean): void {
    if (!isMine) {
      void end(session);
      return;
    }
    entry.session = session;
    entry.established();
    entry.refusals.passed();
    const { leaving } = entry;
    entry.leaving = undefined;
    if (leaving !== undefined) void end(leaving);
    prove();
  }

  async function release(entry: Held): Promise<void> {
    entry.ended = true;
    entry.cancelRetry();
    held.delete(entry);
    const { session, leaving } = entry;
    const mine = round;
    const ended = await endWithin([session, leaving].filter((one) => one !== undefined));
    // What it was leaving is of a pool replaced before, and by now `session` may be as well.
    if (ended || session === undefined || round !== mine) return;
    // No caller waits on a connection that went silent, and it is the others' too: ask it. With none of
    // them established there is nothing to ask, and whoever is dialled next would wait on it for good.
    if ([...held].some((one) => one.session !== undefined)) lost();
    else leave(1);
  }

  /** Off a connection with sessions that did not end: the driver dials the next one on it all the same. */
  function leave(sessions: number): void {
    logger.warn('db.listen.connection_left', { sessions, waitedMs: END_MS });
    replacePool?.();
  }

  /** Once a caller's session stands, so the driver puts this one on its connection. */
  function prove(): void {
    if (proof === undefined || proving !== undefined) return;
    proving = heldFor(proof.channel, proof.heard, undefined, UNTOLD);
    held.add(proving);
    redialOne(proving, 1);
  }

  /** With no caller's session left there is nothing to prove, and a connection to give back. */
  async function stopProving(): Promise<void> {
    const last = proving;
    if (last === undefined || held.size > 1) return;
    proving = undefined;
    look.stop();
    await release(last);
  }

  /** The timer of a loss, or the question it led to. */
  let watching: (() => void) | undefined;
  let losses = 0;
  /** Moved when other sessions take the place of those a question was about: its answer is void. */
  let round = 0;

  function unwatch(): void {
    watching?.();
    watching = undefined;
    look.stop();
    round += 1;
  }

  function watch(): void {
    const wait = proof === undefined ? DRIVER_REDIAL_MS : DRIVER_REDIAL_MS - PROOF_MS;
    watching ??= schedule(() => void judge(), wait);
  }

  function lost(): void {
    // With no session yet, the dial under way is this file's own and has its own retry.
    const listening = [...held].filter(({ session }) => session !== undefined);
    if (listening.length === 0) return;
    for (const entry of listening) entry.silent = true;
    losses += 1;
    watch();
  }

  const quiet = (): readonly Held[] =>
    [...held].filter(({ silent, session }) => silent && session !== undefined);

  async function judge(): Promise<void> {
    const asked = losses;
    const mine = round;
    const verdict = quiet().length === 0 ? 'heard' : ((await proof?.ask()) ?? 'silent');
    if (round !== mine) return;
    watching = undefined;
    // The driver established them again by itself, or somebody spoke.
    if (quiet().length === 0) return;
    if (verdict !== 'unsent') look.judged(verdict === 'heard');
    if (verdict === 'silent') return takeOver();
    // Another connection was lost since it was asked, or it never was: the question stands.
    if (verdict === 'unsent' || losses !== asked) return watch();
    for (const entry of held) entry.silent = false;
  }

  /**
   * Every session, not the silent ones: one driver holds them on ONE connection, and dials another
   * only when the last of them has ended. A dial still under way is on that connection too, so it is
   * overtaken like the rest: the session it lands with is ended (`install`), and nobody's. Whatever
   * has not ended within `END_MS` goes with its pool.
   */
  async function takeOver(): Promise<void> {
    const taken = [...held].map((entry) => {
      entry.dial += 1;
      entry.cancelRetry();
      return { entry, isMine: claim(entry) };
    });
    const sessions = taken.flatMap(({ entry }) => entry.session ?? []);
    for (const { entry } of taken) entry.session = undefined;
    const mine = round;
    const ended = await endWithin(sessions);
    // Whether or not one of them is still wanted: the next `listen` meets what is left here.
    if (!ended && round === mine && replacePool !== undefined) return leave(sessions.length);
    for (const { entry, isMine } of taken) if (isMine()) redialOne(entry, 1);
  }

  /** Whether every one of `sessions` ended in time. */
  function endWithin(sessions: readonly Session[]): Promise<boolean> {
    return new Promise((resolve) => {
      const cancel = schedule(() => resolve(false), END_MS);
      void Promise.all(sessions.map(end)).then(() => {
        cancel();
        resolve(true);
      });
    });
  }

  return {
    async listen(channel, onNotify, onListening) {
      assertListenChannel(channel);
      const refusals = failureStreak({
        event: 'db.listen.redial_failed',
        recoveredEvent: 'db.listen.redialed',
        level: 'warn',
        fields: { channel },
      });
      const entry = heldFor(channel, onNotify, onListening, refusals);
      const isMine = claim(entry);
      const { promise: standing, resolve: established } = Promise.withResolvers<void>();
      entry.established = established;
      held.add(entry);
      try {
        // The driver's own session, never a pin out of the pool: a reserved connection holds the
        // LISTEN and surfaces no notification, and it would cost the pool a slot for good.
        const first = dialOn(entry).then((session) => install(entry, session, isMine()));
        // A dial to a peer that went silent settles when the kernel gives it up, which takes minutes:
        // overtaken by another that stands, it holds nobody.
        await Promise.race([first, standing]);
      } catch (error) {
        // A retirement mid-dial already took this subscription over: its redial is the answer.
        if (entry.dial === 0) {
          held.delete(entry);
          await stopProving();
          if (error instanceof DbError) throw error;
          throw driverError(`LISTEN ${channel}`, error);
        }
      }
      let ended: Promise<void> | undefined;
      return {
        unlisten: () => {
          // Together, for both are on one connection: its silence costs the caller `END_MS` once.
          ended ??= Promise.all([release(entry), stopProving()]).then(() => undefined);
          return ended;
        },
      };
    },
    redial() {
      unwatch();
      for (const entry of held) redialOne(entry, 1);
    },
    move() {
      unwatch();
      for (const entry of held) {
        entry.leaving ??= entry.session;
        redialOne(entry, 1);
      }
    },
    lost,
    used() {
      if (proving !== undefined) look.used();
    },
    drop() {
      unwatch();
      for (const entry of held) {
        entry.ended = true;
        entry.cancelRetry();
      }
      held.clear();
      proving = undefined;
    },
  };
}
