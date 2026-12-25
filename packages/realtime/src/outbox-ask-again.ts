// The one timer a page's outbox holds. A write nobody has decided (a run still going, a rate limit, a
// fault, no answer at all) stops everything behind it, and no other trigger need be coming: the socket
// is up and the page is online. Every open tab holds one, for the write in front, because the tab that
// asked last may be the one that closes; and WHEN is written on the entry, so they ask as one client.

import type { UltimateError } from '@ultimat3/core/page';
import type { QueuedMutation } from './offline-queue-store';
import { knownOffline } from './outbox-slot';
import { FAULT_PATIENCE_MS } from './outbox-verdict';
import { policyDelay, type ReconnectBackoff, type Rng, type Scheduler } from './thundering-herd';

/** Half of each wait is drawn, so the tabs of a restarted server's users do not ask in one instant. */
const CURVE: ReconnectBackoff = { base: 15_000, max: 300_000, factor: 2, jitter: 'equal' };

/** The write in front, as far as asking about it goes. */
export type Asked = Pick<QueuedMutation, 'key' | 'seq' | 'askAt' | 'askIn'>;

/** What a tab waits for when the disk would not say which write another told it of, or would not take what became of one. */
export const UNREAD: Asked = { key: '', seq: 0 };

export interface AskAgain {
  /**
   * A pass stopped at `write`: `error` left it undecided, or its owner is not signed in here (`null`).
   * Writes on the entry when to ask again, unless this tab asking cannot help.
   */
  stopped(write: QueuedMutation, error: UltimateError | null): void;
  /** No pass is running and `head` is in front: one timer for it, or none. Again for the same: kept. */
  arm(head: Asked | undefined): void;
  /** A pass is starting, whoever asked for it, or the queue has left: nothing is armed any more. */
  disarm(): void;
}

export interface AskAgainInit {
  /** How the wait is armed; `undefined` arms none (a server render, a test that replays by hand). */
  readonly schedule: Scheduler | undefined;
  readonly now: () => number;
  readonly rng: Rng;
  /** One pass, unless `answered` says of the write in front that another tab has asked since. */
  readonly replay: (answered: (head: Asked) => boolean) => void;
}

/** What the answer's `Retry-After` said, in ms: core reads the header alone, and never past a day. */
function statedMs(error: UltimateError): number {
  const seconds = error.meta?.['retryAfterSeconds'];
  return typeof seconds === 'number' ? seconds * 1_000 : 0;
}

/** With its `seq`: a key used again is another write, and starts from the first wait. */
const nameOf = ({ seq, key }: Asked): string => `${seq}:${key}`;

export function askAgain(init: AskAgainInit): AskAgain {
  let armed: { readonly cancel: () => void; readonly at: string } | undefined;
  /** `waited`: what its timers were armed for, added up. Never the clock, which goes on in a sleep. */
  let waiting: { readonly write: string; waited: number; asked: number } | undefined;
  /** What the last pass of THIS tab learned no asking of its own can move. */
  let hopeless: string | undefined;
  const cancel = (): void => {
    armed?.cancel();
    armed = undefined;
  };
  const waitOn = (head: Asked) => {
    const write = nameOf(head);
    if (waiting?.write !== write) waiting = { write, waited: 0, asked: 1 };
    return waiting;
  };
  const drawn = (asked: number): number => policyDelay(CURVE, asked, init.rng);
  return {
    disarm: () => {
      cancel();
      hopeless = undefined;
    },
    stopped: (write, error) => {
      // A new build is met by a reload, an absent owner by the sign-in.
      if (error === null || error.code === 'X_BUILD_SKEW') {
        hopeless = nameOf(write);
        return;
      }
      // On top of the stated delay, never instead: one server names the same second to everybody.
      write.askIn = statedMs(error) + drawn(waitOn(write).asked);
      write.askAt = init.now() + write.askIn;
    },
    arm: (head) => {
      const at = head === undefined ? '' : `${nameOf(head)}@${head.askAt}`;
      if (armed?.at === at) return;
      cancel();
      // The end of an outage the browser knows of is met by `online`.
      if (head === undefined || knownOffline() || hopeless === nameOf(head)) return;
      const wait = waitOn(head);
      // The outbox's own bound: a server that says it for as long as it remembers a key will not
      // change its mind. The write stays queued, and the next write or reconnect asks as ever.
      if (wait.waited >= FAULT_PATIENCE_MS) return;
      const { askAt, askIn = 0 } = head;
      // Never longer than it was when it was written: a clock set back since would add hours to it.
      const left = askAt === undefined ? 0 : Math.min(askAt - init.now(), askIn);
      // Already due, and still in front: the pass failed before it could ask, or the tab that was to
      // ask is gone. A wait of its own, or a disk that keeps refusing is read in a loop.
      const ms = left > 0 ? left : drawn(wait.asked);
      const cancelled = init.schedule?.(() => {
        armed = undefined;
        // The timer's own asks only: a person who goes on writing asks each time, and must not
        // wait longer for it.
        wait.asked += 1;
        wait.waited += ms;
        // Never by the clock, which may have been set back since: by what was waited out.
        init.replay((front) => front.askAt !== undefined && front.askAt !== askAt);
      }, ms);
      if (cancelled !== undefined) armed = { cancel: cancelled, at };
    },
  };
}
