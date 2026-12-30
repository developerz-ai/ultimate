// Time passing for a conformance check whose subject may keep it anywhere: on this process's clock,
// which the preload froze, or on a server's, which only a real wait moves. Both are moved, so one
// check holds the double and the service to the same expiry.

import {
  advanceClock,
  captureDeterminism,
  isDeterminismInstalled,
  restoreCapturedDeterminism,
} from './determinism';

/** Real milliseconds between two looks at a server that expires on its own clock. */
const POLL_MS = 20;
/** What a server may take past a ttl: NATS and Redis both expire lazily, on a sweep of their own. */
const GRACE_MS = 5_000;

export interface PassingTime {
  /** `ms` of this process's clock, at once. A server's clock does not see it. */
  skip(ms: number): void;
  /** `ms` on every clock, then until `done`, bounded: the assertion after it says what is wrong. */
  pass(ms: number, done: () => Promise<boolean>): Promise<void>;
}

/** Runs `work` and puts the process's clock back where it was, however it ended. */
export async function withPassingTime<T>(work: (time: PassingTime) => Promise<T>): Promise<T> {
  const before = captureDeterminism();
  const skip = (ms: number): void => {
    if (isDeterminismInstalled()) advanceClock(ms);
  };
  try {
    return await work({
      skip,
      async pass(ms, done) {
        skip(ms);
        for (let waited = 0; waited < ms + GRACE_MS && !(await done()); waited += POLL_MS) {
          await Bun.sleep(POLL_MS);
        }
      },
    });
  } finally {
    restoreCapturedDeterminism(before);
  }
}
