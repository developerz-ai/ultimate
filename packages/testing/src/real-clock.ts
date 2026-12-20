// The one way out of the frozen clock, for as long as a live test needs it. The preload freezes
// `Date` process-wide, and a library that times itself with `Date.now()` stops: `nats` redials once
// `lastConnect + wait <= Date.now()`, so under a frozen clock any positive backoff never elapsed and
// the production backoff could not be exercised (#1780). Only `Date` moves; the seeded RNG stays.

import { RealDateConstructor } from './determinism';
import { deferRestore } from './test-scope';

let open = 0;
/** What `globalThis.Date` was when the first open scope replaced it: the frozen one, normally. */
let outside: DateConstructor | undefined;

/**
 * Real `Date` until disposed — `using _real = realClock();` in a live test's body — and in any case
 * until the test ends (its file, outside a test): the scope is the test scope's, so a `realClock()`
 * left open never hands the wall clock to the next test. Scopes nest in any dispose order: `Date` is
 * the real one while any is open, and goes back to what the first found when the last closes.
 */
export function realClock(): Disposable {
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    open -= 1;
    if (open === 0 && outside !== undefined) {
      globalThis.Date = outside;
      outside = undefined;
    }
  };
  // Registered first: a process with no testing preload refuses before the clock moves.
  deferRestore('realClock()', close);
  if (open === 0) outside = globalThis.Date;
  open += 1;
  globalThis.Date = RealDateConstructor;
  return { [Symbol.dispose]: close };
}
