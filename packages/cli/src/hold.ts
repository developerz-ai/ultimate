// Staying up. A command whose server is still listening when `run` resolves is a command whose
// process `bin.ts` exits out from under — so it hands back a hold, and `dispatch` awaits that
// before the exit code. Ctrl-C then takes core's own three-phase drain (stop accepting, finish
// in-flight, close) instead of killing a query mid-round-trip.

import {
  DRAIN_TIMEOUT_EXIT_CODE,
  drain,
  drainExitCode,
  failureFields,
  installSignalHandlers,
  isDraining,
  type LogFields,
  logger,
  onShutdown,
  systemClock,
} from '@ultimat3/core';

export interface HoldOptions {
  /**
   * What to call once the release is done, with the exit code: `0`, `DRAIN_TIMEOUT_EXIT_CODE` (70)
   * when the drain or the release abandoned work, or 1 when the release threw, which is logged
   * first and rethrown after. Omit and nothing is called.
   *
   * There is exactly one caller: `runRole` in `serve.ts`, which is what `apps/web/server.ts`
   * awaits — the one entry point with nothing above it to end the process. `bin.ts` ends in
   * `process.exit(code)`, so `x dev` and `x mcp` need none of this; a container has no such line,
   * and one non-unref'd interval anywhere in the app then holds an event loop with nothing left to
   * do until `terminationGracePeriodSeconds` runs out and the kubelet SIGKILLs it.
   *
   * A function rather than a boolean because `process.exit` in a library is untestable: this is
   * the seam the test passes a spy through, and the caller is the one that knows.
   */
  readonly exit?: (code: number) => void;
}

/**
 * Wait for a shutdown, then release what core's lifecycle does not own.
 *
 * The wait is on the drain's first phase, never on a signal table of our own: core already owns
 * which signals mean stop, and a second list here would be a second answer to that question. It
 * also means anything else that calls `drain()` — a test, a supervisor, a later role — releases
 * this command too.
 *
 * `release` runs after the drain completes, so in-flight requests still see the database the
 * handler opened them against. It is the resources core never learned about: the embedded
 * Postgres, the worker, the file watcher.
 *
 * It is BOUNDED, and that is not a detail. `drain()` ABANDONS a hook that overruns
 * `ShutdownReason.deadlineAt` — the process is meant to exit without it — and `release` here
 * re-enters the very same teardown one call later: `app.stop()` -> `startRoles().stop()` ->
 * `worker.stop()`, memoised in the package that owns it, so awaiting it is awaiting the promise
 * the drain just walked away from. Unbounded, that hangs forever and the deadline buys nothing.
 *
 * The bound is what is LEFT of the drain's budget, under a floor of `MIN_RELEASE_MS` — see there
 * for why the remainder alone answered `0` on every busy pod and abandoned the teardown before it
 * closed anything.
 */
export function holdUntilShutdown(
  name: string,
  release: () => Promise<void>,
  options: HoldOptions = {},
): () => Promise<void> {
  return armHold(name, release, options).hold;
}

/** A hold whose handlers are already listening, and the way to give them back unheld. */
interface ArmedHold {
  readonly hold: () => Promise<void>;
  /** Uninstall the handlers and the hook without waiting for any shutdown — a boot that failed. */
  readonly disarm: () => void;
  /** Whether the drain that ran was asked for from outside. Known once its `accept` phase began. */
  readonly told: () => boolean;
}

/** What a hold hands `exit` when its release threw: the error is on the log line before it. */
export const STOP_FAILED_EXIT_CODE = 1;

/** A failure on a hold's line: the code by which alerts group it, then the whole of what it says. */
const saidOf = (name: string, error: unknown): LogFields => ({
  name,
  code: 'uncoded',
  ...failureFields(error),
});

/** `drain()`'s own word for a stop nobody signalled: `ServerHandle.stop()`, a failed boot's unwind. */
const UNSIGNALLED = 'manual';

/** The signal handlers and the `accept` hook, installed NOW; the release waits for `hold()`. */
function armHold(name: string, release: () => Promise<void>, options: HoldOptions): ArmedHold {
  const uninstall = installSignalHandlers({ exit: false });
  let unregister = (): void => {};
  let told = false;
  // The hook's own `reason`, not a stopwatch of ours: `deadlineAt` is the instant core computed
  // when the drain began, on the same real monotonic clock, so what is left of the drain's budget
  // is read off the drain's own number and never off a second one of the same length.
  const shuttingDown = new Promise<number>((resolve) => {
    unregister = onShutdown(
      `cli:${name}:hold`,
      (reason) => {
        told = reason.signal !== UNSIGNALLED;
        resolve(reason.deadlineAt);
      },
      { phase: 'accept' },
    );
  });

  let held: Promise<void> | undefined;
  const hold = (): Promise<void> => {
    // Memoised: awaiting a hold twice must not release twice, and `dispatch` is not the only
    // caller a test can be.
    held ??= (async () => {
      const deadlineAt = await shuttingDown;
      // Idempotent in core: this joins the drain already in flight and resolves when its last
      // phase is done. Calling it is what makes `release` the step after the drain, not beside it.
      await drain();
      unregister();
      uninstall();
      const released = await releaseWithin(
        name,
        release,
        releaseBudgetMs(deadlineAt - systemClock.monotonic()),
      ).catch((error: unknown): never => {
        // Said here, where it is known to be the stop: past `runRole` it read `ultimate boot failed`,
        // for a process that had served. Exits whatever the log line does, or that word comes back.
        try {
          if (options.exit !== undefined) logger.fatal('ultimate stop failed', saidOf(name, error));
        } catch {
          // A sink that is gone has nowhere to say so, and its error must not replace this one.
        }
        options.exit?.(STOP_FAILED_EXIT_CODE);
        throw error;
      });
      // 70, never 0, when the drain or this release abandoned work: the exit code is the
      // platform's only record that a write may be half done (core's `drainExitCode`).
      options.exit?.(released ? drainExitCode() : DRAIN_TIMEOUT_EXIT_CODE);
    })();
    return held;
  };
  return {
    hold,
    disarm: () => {
      unregister();
      uninstall();
    },
    told: () => told,
  };
}

/** What a boot answers once it is up: the app, and the hold that keeps the process on it. */
export interface BootedHold<T> {
  readonly app: T;
  readonly hold: () => Promise<void>;
}

/**
 * Boot under the drain's handlers, never ahead of them. `runRole` used to install them after the
 * boot returned, while `startRoles` starts the worker claiming in the middle of it — so a SIGTERM
 * landing between the two (a rollout replacing a pod still booting) met Bun's default and ended a
 * process holding claimed jobs, each one stranded for a whole visibility timeout. Armed first, the
 * same signal is a drain: whatever the boot has started hears core's phases (the worker stops
 * claiming and hands back at its cut-off), and the release — the app's own `stop()` — runs once
 * the boot has finished, so nothing it acquired after the signal is left running.
 *
 * A boot that throws gives the handlers back and rethrows its own error: the refusal is the
 * finding, and handlers left installed would turn the next signal into a drain of nothing.
 */
export async function holdWhileBooting<T extends { stop(): Promise<void> }>(
  name: string,
  boot: () => Promise<T>,
  options: HoldOptions = {},
): Promise<BootedHold<T>> {
  let booted: T | undefined;
  const armed = armHold(name, async () => await booted?.stop(), options);
  let app: T;
  try {
    app = await boot();
  } catch (error) {
    // A boot that failed BECAUSE a drain began under it — a rollout superseding a pod still
    // booting, whose server then met `markReady()`'s `X_LIFECYCLE_DRAINED` — is a pod doing what
    // it was told: finish the drain, say so once at info, exit `drainExitCode()`. It printed a stack trace and
    // exited non-zero, twice a week in production, paging on a normal rollout.
    //
    // Joined before it is judged: the drain names who asked in its `accept` phase, which a web pod
    // reaches only past its readiness grace. One nobody asked for is this boot's own unwinding — a
    // web server's `stop()` is a drain — and its failure is the refusal, rethrown untouched: read
    // as a stop, `ROLE=web` exited 0 for a boot that had failed.
    if (isDraining() && options.exit !== undefined) await drain();
    armed.disarm();
    if (armed.told() && options.exit !== undefined) {
      // The error with it: a boot can fail by itself and meet the stop on its way out.
      logger.info('ultimate boot interrupted by shutdown', saidOf(name, error));
      // The drain's own answer, never a literal 0: 70 when it abandoned work at its deadline.
      options.exit(drainExitCode());
    }
    // Unreachable past a real `process.exit`; a test's `exit` spy returns, and the caller still
    // sees the boot's error rather than an app that never booted.
    throw error;
  }
  booted = app;
  return { app, hold: armed.hold };
}

/**
 * The floor under `release`'s budget, and the reason the drain's REMAINDER alone is the wrong one.
 *
 * The remainder is what is left of a budget that was spent on something else. A drain that used
 * all of it — one request over budget is enough, and that is the ordinary shutdown on a busy pod —
 * hands `release` a NEGATIVE number, `Math.max(0, …)` reads it as `0`, and `setTimeout(resolve, 0)`
 * wins against any teardown whose first await is real work. Measured at `deadlineMs: 60` with one
 * `beginWork()` outstanding: the release STARTED and was abandoned 0ms later, so `app.stop()` never
 * reached the pool close, the NATS close, the cache tiers or the mail driver, and the outbox relay
 * was abandoned somewhere between `driver.enqueue` and `markPublished` — a duplicate job on the
 * next boot. The abandonment is not the harmless "exit slightly early" it was written as: it is
 * every resource the process holds, left to the kernel.
 *
 * So `release` gets a budget of its own, floored, never a leftover. 5s, and the arithmetic is
 * what makes it defensible rather than a feel: `DEFAULT_DEADLINE_MS` is 25s
 * (`packages/core/src/lifecycle.ts`) and `docker/helm/templates/deployments.yaml` sets
 * `terminationGracePeriodSeconds: 45`, so a drain that spends everything PLUS a release that
 * spends everything is 30s — still inside the grace period, so the kubelet never SIGKILLs a
 * process this floor kept alive. It stays a floor and not a clamp: an app that raised
 * `deadlineMs` for a slow teardown keeps the bigger number.
 */
export const MIN_RELEASE_MS = 5_000;

/**
 * What `release` really gets. Non-finite is the floor rather than the input, for the reason
 * `packages/core/src/lifecycle-bounds.test.ts` exists: `Math.max(n, NaN)` is `NaN` and
 * `setTimeout(fn, NaN)` fires on the next tick, which is this whole defect a second time.
 */
export const releaseBudgetMs = (remainingMs: number): number =>
  Number.isFinite(remainingMs) ? Math.max(MIN_RELEASE_MS, remainingMs) : MIN_RELEASE_MS;

/**
 * `release()` raced against its own budget: `true` when it finished, `false` when abandoned.
 *
 * A local race and not core's `settleWithin`, which is internal to `lifecycle-deadline.ts` and not
 * on core's barrel. The semantics are deliberately the same, including the one that matters: a
 * REJECTION still rejects — `dispatch` awaits the hold inside its own `try`, and an embedded
 * database that would not close is a finding on the way out, never a clean exit over it.
 */
async function releaseWithin(
  name: string,
  release: () => Promise<void>,
  budgetMs: number,
): Promise<boolean> {
  // Screened by `releaseBudgetMs`, which is the one answer to "how long does a teardown get" —
  // a second `Math.max` here would be a second, quieter one.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abandoned = new Promise<'abandoned'>((resolve) => {
    timer = setTimeout(() => resolve('abandoned'), budgetMs);
  });
  try {
    const outcome = await Promise.race([release().then(() => 'released' as const), abandoned]);
    if (outcome === 'released') return true;
    logger.warn('X_SHUTDOWN_TIMEOUT', {
      code: 'X_SHUTDOWN_TIMEOUT',
      // Rounded: `deadlineAt - monotonic()` is a float, and `4923.185900000001ms` in a shutdown
      // log reads as a bug in the number rather than as the budget it is.
      cause: `the "${name}" release was still running ${Math.round(budgetMs)}ms after the drain finished and has been ABANDONED — the process exits without it, so anything it held may not be closed`,
      fix: "drain: { deadlineMs: 600_000 }   // in app.config.ts: a budget past the slowest teardown, 10 minutes here (ROLE=worker reads drain.workerDeadlineMs first) — and give the platform's kill timer at least as many seconds",
    });
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
