// The hold is the difference between a dev server and a dev server that has already exited. What
// is worth pinning: it does not resolve while nothing has asked for a shutdown, it waits for the
// whole drain rather than the signal alone, and awaiting it twice releases once.

import { afterEach, describe, expect, test } from 'bun:test';
import {
  beginWork,
  configureLifecycle,
  drain,
  installLogSink,
  onShutdown,
  resetLifecycle,
  systemClock,
} from '@ultimat3/core';
import { dbUnavailable } from '@ultimat3/db';
import { holdUntilShutdown, MIN_RELEASE_MS, releaseBudgetMs } from './hold';

afterEach(() => {
  resetLifecycle();
});

/** One macrotask turn: every continuation already chained has run when it resolves. */
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** What `promise` resolved to, or `fallback` if it has not settled within `count` turns. */
async function settledOr<T>(
  promise: Promise<T>,
  fallback: string,
  count = 20,
): Promise<T | string> {
  let settled: { value: T } | undefined;
  void promise.then((value) => {
    settled = { value };
  });
  for (let left = count; left > 0 && settled === undefined; left -= 1) await turn();
  return settled === undefined ? fallback : settled.value;
}

describe('holdUntilShutdown', () => {
  test('does not resolve, and does not release, while the process is still running', async () => {
    let released = 0;
    const hold = holdUntilShutdown('probe', async () => {
      released += 1;
    });

    expect(await settledOr(hold(), 'pending')).toBe('pending');
    expect(released).toBe(0);
  });

  test('resolves once the drain has run, and releases after it — never during', async () => {
    const order: string[] = [];
    onShutdown(
      'probe:close',
      () => {
        order.push('close-phase');
      },
      { phase: 'close' },
    );
    const hold = holdUntilShutdown('probe', async () => {
      order.push('release');
    });

    const held = hold();
    void drain('SIGINT');
    await held;

    // Release last: a resource freed inside the drain is one an in-flight request still holds.
    expect(order).toEqual(['close-phase', 'release']);
  });

  test('awaiting the hold twice releases exactly once', async () => {
    let released = 0;
    const hold = holdUntilShutdown('probe', async () => {
      released += 1;
    });

    const first = hold();
    const second = hold();
    void drain('SIGTERM');
    await Promise.all([first, second]);

    expect(released).toBe(1);
  });

  test('the wait is on the drain, not on a signal table of its own', async () => {
    // `x verify` and a test both drain without a signal. Waiting on the phase rather than on
    // SIGINT is what makes those release the command too.
    let released = 0;
    const hold = holdUntilShutdown('probe', async () => {
      released += 1;
    });
    const held = hold();
    void drain();
    await held;

    expect(released).toBe(1);
  });

  // The whole shutdown is bounded by ONE budget, and `release` is inside it. `drain()` ABANDONS a
  // hook that overruns the deadline — core's design — and `release` here re-enters the same
  // teardown: `app.stop()` -> `startRoles().stop()` -> `worker.stop()`, memoised in the package
  // that owns it, so awaiting it is awaiting the promise that was just abandoned. Unbounded, the
  // container hung past `terminationGracePeriodSeconds` and the kubelet SIGKILLed it — which is
  // the failure the deadline exists to prevent, arriving one call after the deadline worked.
  //
  // ONE test for both halves of the abandonment path, and the merge is deliberate: the wait IS the
  // assertion, so proving the bound twice costs `MIN_RELEASE_MS` twice for one code path.
  test('a release that never settles still ends the hold, and still exits', async () => {
    configureLifecycle({ deadlineMs: 50 });
    const codes: number[] = [];
    const hold = holdUntilShutdown('probe', () => new Promise<void>(() => {}), {
      exit: (code) => codes.push(code),
    });
    const held = hold();
    const startedAt = systemClock.monotonic();
    const lines: string[] = [];
    const releaseLogSink = installLogSink((line) => lines.push(line));
    try {
      void drain('SIGTERM');
      await held;
    } finally {
      releaseLogSink();
    }
    const elapsed = systemClock.monotonic() - startedAt;
    // The option the boot reads: a `configureLifecycle` call is overwritten by it (`serve-boot.ts`).
    const said = lines.find((line) => line.includes('release was still running')) ?? '{}';
    expect(JSON.parse(said)).toMatchObject({
      code: 'X_SHUTDOWN_TIMEOUT',
      fix: expect.stringMatching(/^drain: \{ deadlineMs: 600_000 \} .*app\.config\.ts/),
    });
    expect(said).not.toContain('configureLifecycle');

    // BOUNDED, and bounded by the floor: the whole point of a budget is that a teardown which will
    // never finish cannot outlive it. `apps/web/server.ts` is the one entry point with nothing
    // above it to exit — `bin.ts` ends in `process.exit(code)` and a container's `runRole` does
    // not — so a hold that ends without calling `exit` leaves an event loop nothing will close.
    // 70, not 0: the release was ABANDONED, so the platform must not record a clean stop.
    expect(codes).toEqual([70]);
    expect(elapsed).toBeLessThan(MIN_RELEASE_MS * 2);
  }, 30_000);

  // Reproduced before the floor existed, with exactly these numbers: `drain()` spends the whole
  // 60ms on the in-flight wait, `deadlineAt - monotonic()` is NEGATIVE by the time the release is
  // reached, `Math.max(0, …)` makes it 0, and `setTimeout(resolve, 0)` beats a teardown whose
  // first await is 20ms. `release` is `app.stop()` — the db pool, NATS, the cache tiers, the mail
  // driver and the outbox relay — so one request over budget meant a pod that closed none of them.
  test('the release gets its own floor when the drain spent the whole deadline', async () => {
    configureLifecycle({ deadlineMs: 60 });
    // One in-flight request, never finished: what makes the drain exhaust its deadline.
    const endWork = beginWork();
    let finished = false;
    // A teardown whose first awaits are real timer turns: each `setTimeout(…, 0)` it arms queues
    // BEHIND the abandon timer `releaseWithin` armed first, so a budget of 0 abandons it every
    // time and the floor never does — ordered by the timer queue, not by a race between delays.
    const hold = holdUntilShutdown('probe', async () => {
      for (let left = 3; left > 0; left -= 1) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      }
      finished = true;
    });
    const held = hold();
    void drain('SIGTERM');
    await held;
    endWork();

    expect(finished).toBe(true);
  }, 30_000);

  test('a budget that is still generous is spent, never shortened to the floor', () => {
    // The floor is a floor. An app that raised `deadlineMs` to ten minutes for a slow teardown
    // gets what it asked for — clamping to `MIN_RELEASE_MS` would be a second, smaller deadline
    // nobody configured.
    expect(releaseBudgetMs(600_000)).toBe(600_000);
    expect(releaseBudgetMs(MIN_RELEASE_MS + 1)).toBe(MIN_RELEASE_MS + 1);
  });

  test('a spent or negative remainder still buys a real release budget', () => {
    // `deadlineAt - monotonic()` is negative exactly when the drain used everything, which is the
    // shutdown most likely to be holding a pool open.
    expect(releaseBudgetMs(-4)).toBe(MIN_RELEASE_MS);
    expect(releaseBudgetMs(0)).toBe(MIN_RELEASE_MS);
    expect(releaseBudgetMs(Number.NaN)).toBe(MIN_RELEASE_MS);
  });

  test('a release that fails rejects the hold rather than exiting 0 over it', async () => {
    // `dispatch` awaits the hold inside its own try, so a database that would not close is a
    // finding on the way out. Swallowing it would report a clean shutdown of a process that
    // still holds the PGlite directory. Coded, like the real release: `RunningServices.stop()`
    // rethrows the first failure it hit, and a bare Error would reach `dispatch` with no fix.
    const hold = holdUntilShutdown('probe', () =>
      Promise.reject(dbUnavailable('the embedded PGlite would not close')),
    );
    const held = hold();
    void drain('SIGINT');

    // Awaited: an unawaited `.rejects` is an assertion the runner never sees fail.
    await expect(held).rejects.toBeUltimateError('X_DB_UNAVAILABLE');
  });
});

/**
 * The exit code is the platform's only record of how a drain went. The hold's `exit(0)` told the
 * kubelet a process stopped cleanly after a shutdown hook had been abandoned mid-write.
 */
describe('the exit code a hold hands back', () => {
  // The process had served, and its log said `ultimate boot failed`.
  test('a release that fails exits 1, said as a failed stop, even through a sink that is gone', async () => {
    const codes: number[] = [];
    const lines: string[] = [];
    const failure = dbUnavailable('would not close');
    const hold = holdUntilShutdown('probe', () => Promise.reject(failure), {
      exit: (code) => codes.push(code),
    });
    const held = hold();
    const sinkGone = new TypeError('sink gone');
    const releaseLogSink = installLogSink((line) => {
      lines.push(line);
      throw sinkGone;
    });
    try {
      void drain('SIGTERM');
      // The release's own error, never the sink's: `HoldOptions.exit` promises it is rethrown.
      await expect(held).rejects.toBe(failure);
    } finally {
      releaseLogSink();
    }
    expect(codes).toEqual([1]);
    const [line = '', ...more] = lines.filter((one) => one.includes('"level":"fatal"'));
    expect(more).toEqual([]);
    expect(JSON.parse(line)).toMatchObject({
      msg: 'ultimate stop failed',
      name: 'probe',
      code: 'X_DB_UNAVAILABLE',
      cause: expect.stringContaining('would not close'),
    });
  });

  test('a shutdown hook abandoned at the deadline exits 70', async () => {
    configureLifecycle({ deadlineMs: 20, readinessGraceMs: 0 });
    onShutdown('slow-flush', () => new Promise<void>(() => {}), { phase: 'close' });
    const codes: number[] = [];
    const hold = holdUntilShutdown('probe', async () => {}, { exit: (code) => codes.push(code) });
    const held = hold();
    void drain('SIGTERM');
    await held;
    expect(codes).toEqual([70]);
  }, 30_000);

  test('a clean drain and a finished release exit 0', async () => {
    configureLifecycle({ deadlineMs: 1_000, readinessGraceMs: 0 });
    const codes: number[] = [];
    const hold = holdUntilShutdown('probe', async () => {}, { exit: (code) => codes.push(code) });
    const held = hold();
    void drain('SIGTERM');
    await held;
    expect(codes).toEqual([0]);
  }, 30_000);
});
