// The one timer the outbox arms. A write still running on the server is answered "not yet", and no
// other trigger is coming: the socket is up and the page is online. Killed with its process, that run
// is given up on when its lease ends (75 s by default), and the write, with all behind it, waited on
// for as long as the person made no other write.

import { FAULT_PATIENCE_MS } from './outbox-verdict';
import { policyDelay, type ReconnectBackoff, type Rng, type Scheduler } from './thundering-herd';

/** Half of each wait is drawn, so the tabs of a restarted server's users do not ask in one instant. */
const CURVE: ReconnectBackoff = { base: 15_000, max: 300_000, factor: 2, jitter: 'equal' };

export interface AskAgain {
  /** A pass stopped at `key`, which is still running on the server. Arms the next ask. */
  stillRunning(key: string): void;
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

export function askAgain(init: AskAgainInit): AskAgain {
  let armed: (() => void) | undefined;
  let waiting: { readonly key: string; readonly since: number; asked: number } | undefined;
  const disarm = (): void => {
    armed?.();
    armed = undefined;
  };
  return {
    disarm,
    stillRunning(key) {
      disarm();
      if (waiting?.key !== key) waiting = { key, since: init.now(), asked: 0 };
      // The outbox's own bound: a server that says it for as long as it remembers a key is not running
      // anything. The write stays queued, and the next write or reconnect asks as ever.
      if (init.now() - waiting.since >= FAULT_PATIENCE_MS) return;
      waiting.asked += 1;
      const run = (): void => {
        armed = undefined;
        init.replay();
      };
      armed = init.schedule?.(run, policyDelay(CURVE, waiting.asked, init.rng));
    },
  };
}
