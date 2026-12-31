// Single responsibility: one `DbClient` over a primary and a read replica. It decides nothing about
// SQL (`replica-route.ts`) and nothing about scope (`replica-scope.ts`) — what lives here is which
// handle a statement is sent on, what happens when the replica will not answer, and the counters
// that make both visible to a test that cannot scrape a metrics endpoint.

import {
  type BreakerTicket,
  breaker,
  type Clock,
  finiteCount,
  isUltimateError,
  logger,
  renderThrowable,
  systemClock,
} from '@ultimat3/core';
import { type DbClient, type DbConnection, isReservable, type ReservableClient } from './client';
import type { CopyInClient } from './copy-in';
import { expectStandby } from './pool-failover';
import { type QueueExit, scopeExit } from './pool-gate';
import { POSITION_CACHE_MS, primaryPosition, replayReader } from './replica-position';
import { isPlainRead } from './replica-route';
import { markScopeWrote, replicaScope } from './replica-scope';
import type { SqlFragment } from './sql';
import { sqlState } from './sqlstate';

export interface ReplicaStats {
  /** Statements the replica answered. */
  readonly replica: number;
  /** Statements sent to the primary, fallbacks included. */
  readonly primary: number;
  /** Replica attempts that failed and were re-run on the primary. */
  readonly fallbacks: number;
  /** True while the breaker is parked and every read is going to the primary. */
  readonly parked: boolean;
}

export interface ReplicatedClientOptions {
  /** Consecutive replica failures before it is parked. */
  readonly breakerFailures?: number | undefined;
  readonly breakerCooldownMs?: number | undefined;
  /** How long one reading of the replica's replay position is reused. Default 50 ms. */
  readonly positionCacheMs?: number | undefined;
  /** Injection seam; production passes neither. */
  readonly clock?: Clock | undefined;
}

export interface ReplicatedClient extends DbClient {
  readonly stats: ReplicaStats;
  /**
   * The primary's WAL position NOW, read on the primary and never routed. Asked once, after a
   * request that wrote has committed, so the caller can carry it to the next request.
   */
  primaryPosition(): Promise<bigint | undefined>;
}

/**
 * Whether a replica failure says the REPLICA could not answer, as opposed to the statement being
 * refused. No SQLSTATE at all is a failure that never reached a server (a refused socket, a closed
 * pool) — the `X_DB_UNAVAILABLE` case. Class `08` is a connection failure, `57P0x` an operator or
 * crash shutdown, `40001` on a standby a conflict with recovery, `25006` a write it refused, and
 * `53300` a replica out of connections. Everything else — `22P02` a bad cast, `42601` a syntax
 * error, `57014` the caller's own timeout — would fail identically on the primary, so it is
 * rethrown: counted, three of them parked a healthy replica, and every one cost two round trips.
 */
function replicaUnavailable(error: unknown): boolean {
  const state = sqlState(error);
  if (state === undefined) return true;
  return (
    state.startsWith('08') ||
    state.startsWith('57P0') ||
    state === '40001' ||
    state === '25006' ||
    state === '53300'
  );
}

/**
 * What the caller's abort takes this statement out with, or `undefined` while the caller is still
 * there — and for a statement no abort takes out (`scopeExit`): a write, a `with` under a hang-up,
 * anything sent by a scope that was already over.
 */
const departure = (exit: QueueExit | undefined): unknown =>
  exit?.signal.aborted === true ? exit.reason() : undefined;

/**
 * An error that says nothing about the REPLICA: the caller's own abort coming back from the cancel
 * it caused, or a value this process refused to bind (`X_INVARIANT`), which reached no server. Both
 * carry no SQLSTATE, which read as an outage: a visitor who hung up had the read run again on the
 * primary, past the abort and so uncancellable, and three of them parked a healthy replica.
 */
function replicaUninvolved(error: unknown, left: unknown): boolean {
  if (!isUltimateError(error)) return false;
  return error.code === 'X_INVARIANT' || (isUltimateError(left) && error.code === left.code);
}

/** Three in a row, then a ten-second rest — an outage costs 3 doubled reads, not every read. */
export const BREAKER_FAILURES = 3;
export const BREAKER_COOLDOWN_MS = 10_000;

/**
 * `primary` answers everything that is not provably a replica-safe read inside an open
 * `withReplicaReads` scope. Reservations are ALWAYS the primary's: `withTransaction` pins a
 * connection through `reserve()`, and a BEGIN that landed on a standby is not a transaction, it is
 * `25006` on the first write inside it.
 *
 * `reserve` is present only when the primary has one, so `isReservable()` keeps answering about the
 * database rather than about this wrapper — a wrapper that always exposed `reserve` would make
 * `runRoot` pin a connection out of a client that cannot pin, and one that never exposed it would
 * make `runRoot` run BEGIN, the statements and COMMIT on three different pooled connections.
 */
export function replicatedClient(
  primary: DbClient,
  replica: DbClient,
  options: ReplicatedClientOptions = {},
): ReplicatedClient {
  // Its refused writes are misroutes this pair re-runs, never a failover to move away from. One client
  // as both is a primary: a write it refuses is a failover.
  if (replica !== primary) expectStandby(replica);
  const clock = options.clock ?? systemClock;
  // Screened HERE as well as by `breaker()`, so a refusal names this function's own option: a
  // `NaN` in either is a breaker that never trips and never parks.
  const limit = finiteCount(
    'replicatedClient',
    'breakerFailures',
    options.breakerFailures ?? BREAKER_FAILURES,
    1,
  );
  const cooldown = finiteCount(
    'replicatedClient',
    'breakerCooldownMs',
    options.breakerCooldownMs ?? BREAKER_COOLDOWN_MS,
    1,
  );
  let replicaCount = 0;
  let primaryCount = 0;
  let fallbackCount = 0;
  // Core's one breaker machine: monotonic time, so an NTP step never un-parks it. After the
  // cooldown ONE read probes the replica and the rest take the primary until it answers.
  const gate = breaker({ name: 'db.replica', failures: limit, cooldownMs: cooldown, clock });
  const parked = (): boolean => gate.state() === 'open';
  const replay = replayReader(
    replica,
    clock,
    finiteCount(
      'replicatedClient',
      'positionCacheMs',
      options.positionCacheMs ?? POSITION_CACHE_MS,
      0,
    ),
  );

  /** The breaker's ticket when the statement goes to the replica, else `undefined`. */
  async function nodeIsReplica(
    text: string,
    exit: QueueExit | undefined,
  ): Promise<BreakerTicket | undefined> {
    const scope = replicaScope();
    // No scope: nobody declared these reads replica-safe, so this is a single-pool client.
    if (scope === undefined) return undefined;
    if (!isPlainRead(text)) {
      markScopeWrote();
      return undefined;
    }
    // Read-your-writes, and the reason the flag is on a mutable scope value rather than computed
    // per statement: once this scope has written, every later read in it is the primary's. A
    // replica is behind by an unbounded amount — streaming lag is not a number this tier can know
    // — so "the row I just inserted" is the one question a standby is guaranteed to answer wrong.
    if (scope.wrote) return undefined;
    // Read-your-writes ACROSS requests: an earlier request's write the replica has not replayed yet.
    // Before `admit()`, never after: `admit()` spends the half-open probe, and a read then sent to
    // the primary for being behind would strand the probe until it lapsed.
    //
    // A PARKED replica is not asked at all: the question is a statement on the standby, so every
    // request carrying a position paid the dead replica's whole connect or statement timeout
    // before reaching the primary — the outage the breaker exists to keep off the request path.
    // `state()` only reads, so the half-open probe is still there once the cooldown lapses.
    if (scope.minPosition !== undefined) {
      if (parked()) return undefined;
      const caughtUp = await replay.caughtUp(scope.minPosition);
      // Gone while the standby was asked: sent now, on either node, nothing could cancel it.
      const left = departure(exit);
      if (left !== undefined) throw left;
      if (!caughtUp) return undefined;
    }
    // Last, so only a statement about to reach the replica consumes the half-open probe.
    return gate.admit();
  }

  async function send<T>(fragment: SqlFragment, on: (client: DbClient) => Promise<T>): Promise<T> {
    // Taken before anything is awaited: a scope already over by now is watched by nobody.
    const exit = scopeExit(fragment.text);
    const ticket = await nodeIsReplica(fragment.text, exit);
    if (ticket === undefined) {
      primaryCount += 1;
      return on(primary);
    }
    try {
      const answer = await on(replica);
      replicaCount += 1;
      gate.succeeded(ticket);
      return answer;
    } catch (error) {
      const left = departure(exit);
      if (replicaUninvolved(error, left)) {
        gate.released(ticket);
        throw error;
      }
      if (!replicaUnavailable(error)) {
        // The replica answered — with a refusal of the statement — so it is up, and the run of
        // failures the breaker is counting is over.
        gate.succeeded(ticket);
        throw error;
      }
      // Re-running is exactly-once, not at-least-once: only `isPlainRead` statements reach here,
      // and a statement a standby refused (`25006`) never executed. A replica outage therefore
      // costs latency and never an answer — which is the whole point, since a read replica is a
      // capacity tier and must not become a new way for the app to be down.
      gate.failed(ticket);
      // The replica failed AND the caller is gone: the failure counts, the second read does not run.
      if (left !== undefined) throw left;
      // A read's verb over a function that writes (`select raise_price(30)`): the primary runs it
      // below, so this scope has written, and its next read may not go back to a replica.
      if (sqlState(error) === '25006') markScopeWrote();
      fallbackCount += 1;
      // `renderThrowable`, never `${error}`: a driver error's `message` getter is app code.
      logger.warn('db.replica_fallback', {
        error: renderThrowable(error),
        consecutiveFailures: gate.failures(),
        parked: parked(),
      });
      primaryCount += 1;
      return on(primary);
    }
  }

  const base: ReplicatedClient = {
    get stats(): ReplicaStats {
      return {
        replica: replicaCount,
        primary: primaryCount,
        fallbacks: fallbackCount,
        parked: parked(),
      };
    },
    primaryPosition: () => primaryPosition(primary),
    query: <T>(fragment: SqlFragment) => send(fragment, (client) => client.query<T>(fragment)),
    one: <T>(fragment: SqlFragment) => send(fragment, (client) => client.one<T>(fragment)),
    execute: (fragment: SqlFragment) => send(fragment, (client) => client.execute(fragment)),
  };

  // A COPY is a write: the primary's, always, and it marks the scope written as any write does so
  // the reads after it are the primary's too. Present only when the primary copies.
  const copying = primary as DbClient & Partial<CopyInClient>;
  if (typeof copying.copyIn === 'function') {
    const copyIn = copying.copyIn.bind(copying);
    Object.assign(base, {
      copyIn: (target: SqlFragment, rows: Iterable<readonly unknown[]>) => {
        markScopeWrote();
        primaryCount += 1;
        return copyIn(target, rows);
      },
    });
  }

  if (!isReservable(primary)) return base;
  const reservable: ReplicatedClient & ReservableClient = {
    ...base,
    get stats(): ReplicaStats {
      return base.stats;
    },
    primaryPosition: base.primaryPosition,
    reserve: (): Promise<DbConnection> => primary.reserve(),
  };
  return reservable;
}
