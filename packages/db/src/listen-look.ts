// Single responsibility: when a client's `LISTEN` sessions are looked at, though nobody said that one
// was lost. A connection whose peer vanished without a word stays open until the kernel gives the peer
// up, and until then the driver says nothing. What is done then is `pool-listeners.ts`'s, as for a loss.
//
// Only behind a statement of the client's own. Every role holds such a session, and one that asked by
// the clock would keep a Postgres awake day and night that sleeps, and costs nothing, while nobody uses it.

import type { Scheduler } from '@ultimat3/core';

/** From a statement to the look behind it, so one a minute at most, and none of a client at rest. */
export const LOOK_MS = 60_000;

/**
 * Looks that may end in silence on a path no notification ever came through. A pooler in transaction
 * mode that nobody declared delivers none, and the sessions behind it would be dialled anew every minute.
 */
const UNPROVEN_LOOKS = 2;

export interface ListenLook {
  /** A statement goes out. Called for every one, so it is a comparison or two where a look is due. */
  used(): void;
  /** A notification came that the client did not send itself: what the next look would ask. */
  heard(): void;
  /** What the client's own question found. */
  judged(isHeard: boolean): void;
  /** No look is due any more: the sessions are others, or none. */
  stop(): void;
}

export function listenLook(schedule: Scheduler, look: () => void): ListenLook {
  let cancel: (() => void) | undefined;
  let isAnswered = false;
  let looksLeft = UNPROVEN_LOOKS;
  const due = (): void => {
    cancel = undefined;
    const isHeard = isAnswered;
    isAnswered = false;
    if (!isHeard) look();
  };
  return {
    used() {
      if (cancel === undefined && looksLeft > 0) cancel = schedule(due, LOOK_MS);
    },
    heard() {
      isAnswered = true;
      looksLeft = Number.POSITIVE_INFINITY;
    },
    judged(isHeard) {
      looksLeft = isHeard ? Number.POSITIVE_INFINITY : looksLeft - 1;
    },
    stop() {
      cancel?.();
      cancel = undefined;
      isAnswered = false;
    },
  };
}
