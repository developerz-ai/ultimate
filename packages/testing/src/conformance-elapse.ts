// Time passing for a conformance check whose subject may keep it anywhere: on this process's clock,
// stopped here if the preload did not, or on a server's, which only a real wait moves. Both are
// moved, so one check holds the double and the service to the same expiry.

import { expect } from 'bun:test';
import {
  advanceClock,
  captureDeterminism,
  installDeterminism,
  realPerformanceNow,
  restoreCapturedDeterminism,
} from './determinism';

/** Real milliseconds between two looks at a server that expires on its own clock. */
const POLL_MS = 20;
/** What a server may take past a ttl: NATS and Redis both expire lazily, on a sweep of their own. */
const GRACE_MS = 5_000;

/**
 * The deadline of a check that waits, for the suite that runs it: past the wait's own bound, so a
 * subject that breaks the rule is told by the assertion and never by the runner, whose timeout no
 * warning can stand in for.
 */
export const ELAPSE_TEST_MS = 30_000;

export interface PassingTime {
  /** `ms` of this process's clock, at once. A server's clock does not see it. */
  skip(ms: number): void;
  /**
   * `ms` on every clock, then until `done`, bounded: the assertion after it says what is wrong. The
   * answer is whether this process's clock alone did it, for a ttl of `ms` given inside `work`: less
   * than half of it had passed anywhere else since `work` began. Half, for a server that counts whole
   * milliseconds and is early by one; a slow run answers `false`, which only asks a check for less.
   */
  pass(ms: number, done: () => Promise<boolean>): Promise<boolean>;
}

const within = async <T>(work: Promise<T>, ms: number): Promise<T | 'late'> => {
  const late = Promise.withResolvers<'late'>();
  const timer = setTimeout(() => late.resolve('late'), ms);
  try {
    return await Promise.race([work, late.promise]);
  } finally {
    clearTimeout(timer);
  }
};

/** How many are under way, and the clock from before the first: a process has one, whoever moves it. */
let open = 0;
let before: ReturnType<typeof captureDeterminism> | undefined;

/** Runs `work` on a stopped clock; the last one to end puts the process's back as it was. */
export async function withPassingTime<T>(
  work: (time: PassingTime) => Promise<T>,
  graceMs: number = GRACE_MS,
): Promise<T> {
  if (open === 0) {
    before = captureDeterminism();
    if (!before.installed) {
      installDeterminism({ now: Date.now() });
      // The clock alone: a bus names its inboxes off `Math.random`, and a seed is the same each time.
      Math.random = before.random;
    }
  }
  open += 1;
  const skip = (ms: number): void => void advanceClock(ms);
  const began = realPerformanceNow();
  try {
    return await work({
      skip,
      async pass(ms, done) {
        const from = realPerformanceNow();
        const spent = (): number => realPerformanceNow() - from;
        const bound = ms + graceMs;
        skip(ms);
        while (spent() < bound) {
          const answer = await within(done(), Math.max(1, bound - spent()));
          if (answer === 'late') {
            return expect.unreachable(`the subject did not answer a read within ${bound}ms`);
          }
          if (answer) return realPerformanceNow() - began < ms / 2;
          await Bun.sleep(POLL_MS);
        }
        return false;
      },
    });
  } finally {
    open -= 1;
    if (open === 0 && before !== undefined) restoreCapturedDeterminism(before);
  }
}
