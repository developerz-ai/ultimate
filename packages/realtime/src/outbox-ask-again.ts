// The one timer a page's outbox arms. A write nobody has decided (a run still going, a rate limit, a
// fault, no answer at all) stops everything behind it, and no other trigger need be coming: the socket
// is up and the page is online. It waited for as long as the person made no other write.

import type { UltimateError } from '@ultimat3/core/page';
import type { QueuedMutation } from './offline-queue-store';
import { knownOffline } from './outbox-slot';
import { FAULT_PATIENCE_MS } from './outbox-verdict';
import { policyDelay, type ReconnectBackoff, type Rng, type Scheduler } from './thundering-herd';

/** Half of each wait is drawn, so the tabs of a restarted server's users do not ask in one instant. */
const CURVE: ReconnectBackoff = { base: 15_000, max: 300_000, factor: 2, jitter: 'equal' };

export interface AskAgain {
  /**
   * A pass stopped at `write`, undecided by `error`. Arms the next ask, unless asking cannot help.
   * Once per pass, and each pass disarms as it starts: that is what makes it one timer.
   */
  undecided(write: QueuedMutation, error: UltimateError): void;
  /** A pass is starting, whoever asked for it, or the queue has left: nothing is armed any more. */
  disarm(): void;
}

export interface AskAgainInit {
  /** How the wait is armed; `undefined` arms none (a server render, a test that replays by hand). */
  readonly schedule: Scheduler | undefined;
  readonly now: () => number;
  readonly rng: Rng;
  readonly replay: () => void;
}

/** What the answer's `Retry-After` said, in ms: core reads the header alone, and never past a day. */
function statedMs(error: UltimateError): number {
  const seconds = error.meta?.['retryAfterSeconds'];
  return typeof seconds === 'number' ? seconds * 1_000 : 0;
}

export function askAgain(init: AskAgainInit): AskAgain {
  let armed: (() => void) | undefined;
  let waiting: { readonly write: string; readonly since: number; asked: number } | undefined;
  const disarm = (): void => {
    armed?.();
    armed = undefined;
  };
  return {
    disarm,
    undecided({ key, seq }, error) {
      // A new build is met by a reload, and the end of an outage the browser knows of by `online`.
      if (error.code === 'X_BUILD_SKEW' || knownOffline()) return;
      // With its `seq`: a key used again is another write, and starts from the first wait.
      const write = `${seq}:${key}`;
      if (waiting?.write !== write) waiting = { write, since: init.now(), asked: 1 };
      const wait = waiting;
      // The outbox's own bound: a server that says it for as long as it remembers a key will not
      // change its mind. The write stays queued, and the next write or reconnect asks as ever.
      if (init.now() - wait.since >= FAULT_PATIENCE_MS) return;
      const run = (): void => {
        armed = undefined;
        // Its own asks only: a person who goes on writing asks each time, and must not wait longer.
        wait.asked += 1;
        init.replay();
      };
      // On top of the stated delay, never instead: one server names the same second to everybody.
      armed = init.schedule?.(run, statedMs(error) + policyDelay(CURVE, wait.asked, init.rng));
    },
  };
}
