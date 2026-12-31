// Letting go of sockets whose re-auth has had no answer for longer than the app allows. The way out is
// the drain's: a `reconnect` frame with a delay of the page's own, so the page dials again and is
// authenticated anew. Never the refusal a sign-out is told by: the session may be as good as ever, and
// the page keeps it, its reads and what it has queued.

import { type Clock, logger } from '@ultimat3/core';
import { CLOSE, type SocketRegistry, type SyncSocket } from './socket';
import type { GrantBook } from './sync-auth';
import { drainPlan, type Rng, reconnectFrame } from './thundering-herd';

/** The close reason, and what the page's next dial is answered while the authenticator is away. */
const CODE = 'X_SOCKET_AUTH_UNAVAILABLE';

export interface ReauthLimitInit {
  /** `undefined`: no limit, and nothing here ever closes a socket. */
  readonly limitMs: number | undefined;
  readonly grants: GrantBook;
  readonly sockets: SocketRegistry;
  readonly clock: Clock;
  /** The drain's window: how far apart the pages come back. */
  readonly spreadMs: number;
  readonly rng?: Rng | undefined;
  readonly evict: (socket: SyncSocket, code: number, reason: string) => unknown;
}

export class ReauthLimit {
  readonly #init: ReauthLimitInit;
  /** Closed in the outage that is on, and not said yet. */
  #closed = 0;

  constructor(init: ReauthLimitInit) {
    this.#init = init;
  }

  /**
   * Lets go of every socket that is over the limit now, all in one step. A page closes its end on the
   * frame, so waiting between them for the presence leaves would hold none of those back.
   */
  enforce(): void {
    const { limitMs, grants, sockets, clock, spreadMs, rng, evict } = this.#init;
    if (limitMs === undefined) return;
    const overdue = grants.overdue(limitMs, clock.now().getTime());
    for (const { socketId, afterMs } of drainPlan(overdue, { spreadMs, ...(rng ? { rng } : {}) })) {
      const socket = sockets.get(socketId);
      if (socket === undefined) continue;
      socket.send(reconnectFrame(afterMs, 'rebalance'));
      evict(socket, CLOSE.overloaded, CODE);
      this.#closed += 1;
    }
    // Sockets fall due apart, as they were dialled: the line waits for the last, or for an answer.
    if (!grants.waiting) this.say();
  }

  /** The outage is over, or the node is: how many sockets it cost, on one line. */
  say(): void {
    if (this.#closed === 0) return;
    const seconds = String((this.#init.limitMs ?? 0) / 1_000);
    logger.warn('sync.reauthenticate gave up', {
      code: CODE,
      sockets: this.#closed,
      cause: `the app's authenticator had no answer for ${String(this.#closed)} open socket(s) in ${seconds} s (reauthFailureLimitMs), so the node closed them. Nobody was signed out: each page dials again by itself, and is let in once the authenticator answers`,
      fix: 'x doctor --json   # what the authenticator threw is in the "sync.reauthenticate failed" line before this one',
    });
    this.#closed = 0;
  }
}
