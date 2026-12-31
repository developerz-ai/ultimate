// Who a socket is, and for how long. The `sync` node evaluates no credential of its own — an app
// supplies `authenticate` — so this file owns the shape of that answer, the per-node book that
// holds it, and the pass that re-decides one whose window has closed.

import type { Actor, Clock } from '@ultimat3/core';
import { finiteOption, isSessionRefusal, systemClock } from '@ultimat3/core';
import { GrantDecisionTimeoutError, GrantRefreshTimeoutError } from './errors';
import { type Scheduler, timeoutScheduler } from './thundering-herd';

/**
 * How long one grant's `refresh()` may hold the re-auth pass. The pass is serial and one at a
 * time, so a single call that never settles stopped every later grant on the node from being
 * renewed OR revoked. On by default with no "off": a non-positive value takes the default.
 */
export const DEFAULT_GRANT_REFRESH_DEADLINE_MS = 10_000;

/** An authenticator that answers nobody for this long is away for everybody, asked or not. */
const SILENCE_MS = 60_000;

/** Sockets re-decided at once after one of them hung; until then it is one at a time. */
const LANES_AFTER_A_HANG = 16;

/**
 * One connection's identity. A grant, not an `Actor`, because a websocket outlives every credential
 * that opened it: a token with a 15-minute TTL on a socket that stays up for hours is a subscription
 * authorized once and served forever, which is the hole `expiresAt` closes.
 *
 * `refresh` is the app's, and the framework retains no credential of its own for it. That is the
 * whole reason the seam is a closure: re-reading the upgrade `Request` would mean holding one per
 * socket for the life of the connection, and an app that closes over a token string holds the two
 * fields it actually needs. Omit it and an expired grant simply closes the socket — the client
 * re-dials with a fresh credential, which is the safe default and costs one reconnect.
 */
export interface SyncGrant {
  readonly actor: Actor;
  /** Epoch ms this grant stops being true. Omitted = never re-decided on a clock. */
  readonly expiresAt?: number;
  /** Re-resolve this connection without a reconnect. `null` means the actor is gone. */
  refresh?: () => Promise<SyncGrant | null>;
}

/**
 * The app's answer to "who is dialling". Called once per upgrade, before `server.upgrade`, so a
 * refused credential never costs a websocket. `null` is a decision (nobody may open this socket);
 * a throw is a failure (nothing was decided) — the node answers those differently, because reading
 * an auth backend timeout as a denial is the same class of bug as reading a dead pool as a row
 * policy refusing a row. One throw IS a decision: a session refusal (`isSessionRefusal`, core's
 * one list — `X_UNAUTHENTICATED`, `X_SESSION_EXPIRED`), which `@ultimat3/auth`'s `authenticate()`
 * raises for a revoked, expired or forged cookie. It is answered exactly as `null` is.
 */
export type SyncAuthenticator = (request: Request) => Promise<SyncGrant | null>;

interface HeldGrant {
  readonly grant: SyncGrant;
  /** Monotonic: when the authenticator last answered for this socket, its upgrade included. */
  readonly answeredAt: number;
  /** It was asked about this one since, and did not answer. */
  readonly failed: boolean;
  /** The answer still behind a grant that `askAgain` made due. */
  readonly standing?: SyncGrant;
}

/**
 * The grants of the sockets on this node, keyed by socket id.
 *
 * Off `SyncSocket` on purpose: that object's budget is ~1KB per connection and it is the only
 * per-socket allocation a million-socket node is costed against, so an auth lifetime — a closure,
 * an expiry and an actor — lives beside the socket table instead of inside it. Empty, and costing
 * nothing, on a node with no authenticator.
 */
export class GrantBook {
  readonly #held = new Map<string, HeldGrant>();
  readonly #clock: Pick<Clock, 'monotonic'>;
  /** When the authenticator last answered for anybody here. */
  #answeredAt: number;
  /** When it was first asked since then and did not answer; `undefined` while it answers. */
  #silentSince: number | undefined;

  constructor(clock: Pick<Clock, 'monotonic'> = systemClock) {
    this.#clock = clock;
    this.#answeredAt = clock.monotonic();
  }

  /** What the authenticator answered for this socket. */
  set(socketId: string, grant: SyncGrant): void {
    const before = this.#held.get(socketId);
    // The grant that stood behind `askAgain`, handed back: nobody was asked.
    if (before?.standing === grant) {
      this.#held.set(socketId, { grant, answeredAt: before.answeredAt, failed: before.failed });
      return;
    }
    this.answered();
    this.#held.set(socketId, { grant, answeredAt: this.#answeredAt, failed: false });
  }

  get(socketId: string): SyncGrant | undefined {
    return this.#held.get(socketId)?.grant;
  }

  delete(socketId: string): void {
    this.#held.delete(socketId);
  }

  get size(): number {
    return this.#held.size;
  }

  /** The authenticator answered somebody, a "no" included. */
  answered(): void {
    this.#answeredAt = this.#clock.monotonic();
    this.#silentSince = undefined;
  }

  /** It was asked about this grant, and raised or did not answer in time. */
  failed(socketId: string, grant: SyncGrant): void {
    const held = this.#held.get(socketId);
    // Gone, or answered anew, while it was asked about: that one's trouble is nobody else's.
    if (held?.grant !== grant) return;
    this.#silentSince ??= this.#clock.monotonic();
    this.#held.set(socketId, { ...held, failed: true });
  }

  /**
   * Due at the next pass though it may be good for long: what its actor may read could not be asked.
   * The pass is handed the same grant again, and the app's `refresh` runs when that one is over.
   */
  askAgain(socketId: string, clock: Clock): void {
    const before = this.#held.get(socketId);
    if (before === undefined) return;
    const { grant: held } = before;
    const { actor, expiresAt = Number.POSITIVE_INFINITY } = held;
    const refresh = async (): Promise<SyncGrant | null> =>
      expiresAt > clock.now().getTime() ? held : ((await held.refresh?.()) ?? null);
    const grant = { actor, expiresAt: 0, refresh };
    this.#held.set(socketId, { ...before, grant, standing: before.standing ?? held });
  }

  /** Grants whose window has closed. One with no `expiresAt` never appears here. */
  expired(now: number): readonly (readonly [string, SyncGrant])[] {
    const out: (readonly [string, SyncGrant])[] = [];
    for (const [socketId, { grant }] of this.#held) {
      if (grant.expiresAt !== undefined && grant.expiresAt <= now) out.push([socketId, grant]);
    }
    return out;
  }

  /**
   * Sockets whose grant is over and had no answer for `limitMs`. One that is still waiting for its
   * turn is among them only when nobody else had an answer in that time either, and whoever was asked
   * got none for `SILENCE_MS` on end: a pass held up by a few is no reason to let go of those behind
   * them, and waiting for each one's own failure would take ten seconds a socket.
   */
  overdue(limitMs: number, now: number): readonly string[] {
    const at = this.#clock.monotonic();
    const silentFor = this.#silentSince === undefined ? 0 : at - this.#silentSince;
    const nobody = silentFor >= Math.min(limitMs, SILENCE_MS) && at - this.#answeredAt >= limitMs;
    const out: string[] = [];
    for (const [socketId, { grant, standing, answeredAt, failed }] of this.#held) {
      const { expiresAt = Number.POSITIVE_INFINITY } = standing ?? grant;
      if (expiresAt > now || at - answeredAt < limitMs) continue;
      if (failed || nobody) out.push(socketId);
    }
    return out;
  }

  /** Somebody here waits for an answer, or will at a coming pass while nobody gets one. */
  get waiting(): boolean {
    for (const { grant, failed } of this.#held.values()) {
      if (failed || (this.#silentSince !== undefined && grant.expiresAt !== undefined)) return true;
    }
    return false;
  }
}

export interface GrantSweepDeps {
  readonly grants: GrantBook;
  readonly clock: Clock;
  /**
   * The grant was renewed: re-decide every subscription this socket holds, under the new actor.
   * Called with a third argument, which an implementation takes as `decided?: () => void` and calls
   * after each seat (`SeatBySeat`). Not in this type before a major: the lock reads that as a break.
   */
  onActor: (socketId: string, actor: Actor) => Promise<void>;
  /** Nobody may hold this socket any longer. The caller closes it. */
  onRevoked: (socketId: string) => void;
  /**
   * `refresh` raised, or did not answer in time: the grant is kept and retried on the next pass. Or
   * `onActor` did: `onRevoked` has been called for the socket.
   */
  onRefreshFailed?: (socketId: string, error: unknown) => void;
  /** See `DEFAULT_GRANT_REFRESH_DEADLINE_MS`. */
  readonly refreshDeadlineMs?: number | undefined;
  /** Injected so that deadline is provable without waiting for one. Production uses `setTimeout`. */
  readonly schedule?: Scheduler | undefined;
}

export interface GrantSweepResult {
  readonly refreshed: number;
  readonly revoked: number;
  readonly failed: number;
}

/**
 * One pass over the expired grants. The clock is injected because a re-auth only provable by
 * sleeping is a re-auth no test proves — the same rule the client's reconnect timer already follows.
 *
 * A `refresh` that raises keeps its grant: a denial and a failure never share an answer here either,
 * and signing every connected user out because the auth backend timed out is a bigger outage than
 * the one it would be responding to. It stays expired, so the next pass retries it — and every
 * failure is reported, because a socket that cannot be re-decided is not a socket anyone should
 * discover from a graph of connection counts.
 *
 * Except a session refusal, which is a denial that happens to arrive as a throw: read as a failure,
 * a socket opened with a cookie that was then signed out kept streaming under its actor.
 *
 * An `onActor` that raises or goes silent is the other way round: the socket is CLOSED. Its actor is
 * already the new one while some seats still stand on the old one's answer, and there is no saying
 * which. The client dials again and every seat is decided from nothing. After the first, the others
 * run beside each other: a loader every socket needs would otherwise hold a sign-out for a deadline
 * per socket.
 */
export async function sweepGrants(deps: GrantSweepDeps): Promise<GrantSweepResult> {
  const now = deps.clock.now().getTime();
  const declared = finiteOption(
    'sweepGrants',
    'refreshDeadlineMs',
    deps.refreshDeadlineMs ?? DEFAULT_GRANT_REFRESH_DEADLINE_MS,
  );
  const deadlineMs = declared > 0 ? declared : DEFAULT_GRANT_REFRESH_DEADLINE_MS;
  const schedule = deps.schedule ?? timeoutScheduler;
  let refreshed = 0;
  let revoked = 0;
  let failed = 0;
  let lanes = 1;
  const deciding = new Set<Promise<void>>();
  const decide = async (socketId: string, held: SyncGrant): Promise<void> => {
    try {
      await reDecided(deps.onActor, socketId, held.actor, deadlineMs, schedule);
      refreshed += 1;
    } catch (error) {
      failed += 1;
      lanes = LANES_AFTER_A_HANG;
      deps.onRefreshFailed?.(socketId, error);
      if (deps.grants.get(socketId) !== held) return;
      deps.grants.delete(socketId);
      deps.onRevoked(socketId);
    }
  };
  for (const [socketId, grant] of deps.grants.expired(now)) {
    // Closed while the ones before it were asked: its answer is nobody's any more.
    if (deps.grants.get(socketId) !== grant) continue;
    let next: SyncGrant | null;
    try {
      next = grant.refresh ? await within(grant.refresh(), socketId, deadlineMs, schedule) : null;
    } catch (error) {
      if (!isSessionRefusal(error)) {
        failed += 1;
        deps.grants.failed(socketId, grant);
        deps.onRefreshFailed?.(socketId, error);
        continue;
      }
      next = null;
    }
    // Asked again, because `refresh` is the app's and awaiting it is awaiting a token service: the
    // socket may have closed meanwhile (its grant deleted) or been re-granted. Written back
    // regardless, a closed socket's grant stayed in the book and was refreshed forever.
    if (deps.grants.get(socketId) !== grant) continue;
    if (next === null) {
      if (grant.refresh) deps.grants.answered();
      deps.grants.delete(socketId);
      deps.onRevoked(socketId);
      revoked += 1;
      continue;
    }
    deps.grants.set(socketId, next);
    const one = decide(socketId, next).finally(() => deciding.delete(one));
    deciding.add(one);
    while (deciding.size >= lanes) await Promise.race(deciding);
  }
  await Promise.all(deciding);
  return { refreshed, revoked, failed };
}

/**
 * `refresh()`, or a coded timeout. The call itself cannot be cancelled and this does not pretend
 * to: it runs on with nobody listening, and `Promise.race` keeps its late rejection handled.
 */
function within(
  refreshing: Promise<SyncGrant | null>,
  socketId: string,
  afterMs: number,
  schedule: Scheduler,
): Promise<SyncGrant | null> {
  let disarm: () => void = () => undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    disarm = schedule(() => reject(new GrantRefreshTimeoutError({ socketId, afterMs })), afterMs);
  });
  const settled = Promise.race([refreshing, deadline]);
  // An armed timer per answered refresh is a leak, and keeps a draining process alive.
  void settled.then(disarm, disarm);
  return settled;
}

/**
 * `onActor` as it is called: with one more argument, to be called after each seat. The deadline then
 * measures silence, never how many seats a socket has. One that ignores it has `afterMs` in all.
 */
type SeatBySeat = (socketId: string, actor: Actor, decided: () => void) => Promise<void>;

/** `onActor()`, or a coded timeout once `afterMs` pass with nothing decided. */
async function reDecided(
  onActor: SeatBySeat,
  socketId: string,
  actor: Actor,
  afterMs: number,
  schedule: Scheduler,
): Promise<void> {
  const silence = Promise.withResolvers<never>();
  let disarm: () => void = () => undefined;
  let over = false;
  const listen = (): void => {
    disarm();
    // Given up on, `onActor` runs on with nobody listening: its next answer arms nothing.
    if (over) return;
    disarm = schedule(
      () => silence.reject(new GrantDecisionTimeoutError({ socketId, afterMs })),
      afterMs,
    );
  };
  listen();
  try {
    await Promise.race([onActor(socketId, actor, listen), silence.promise]);
  } finally {
    over = true;
    disarm();
  }
}
