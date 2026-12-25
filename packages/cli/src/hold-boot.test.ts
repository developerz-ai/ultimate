// A signal during boot is a drain, not a kill. `runRole` installed its signal handlers only after
// `serveApp` returned, while the worker starts claiming inside `startRoles` — so a SIGTERM landing
// between the two (a rollout replacing a pod still booting) found no handler, and Bun's default
// ended a process holding claimed jobs: every one waited out its visibility timeout.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  type Ctx,
  configureLifecycle,
  ctxOf,
  drain,
  installLogSink,
  lifecycleState,
  markReady,
  onShutdown,
  resetLifecycle,
} from '@ultimat3/core';
import type { JobDriver, NackOptions, QueueStats } from '@ultimat3/jobs';
import { job, jobWorker, memoryJobDriver, resetJobs, type Worker } from '@ultimat3/jobs';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import { holdWhileBooting } from './hold';

const context = (): Ctx => ctxOf({ role: 'worker', buildId: 'test' });

function passthrough<T>(): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'ultimate-test',
      validate: (value: unknown) => ({ value: value as T }),
    },
  };
}

/** Listeners on SIGTERM — what decides whether the process drains or simply dies. */
const sigtermListeners = (): number => process.listenerCount('SIGTERM');

beforeEach(() => {
  resetLifecycle();
  resetJobs();
});

afterEach(() => {
  resetLifecycle();
  resetJobs();
});

describe('holdWhileBooting', () => {
  test('a SIGTERM during boot drains the worker the boot started: its job handed back', async () => {
    configureLifecycle({ deadlineMs: 200 });
    const base = memoryJobDriver();
    const nacks: NackOptions[] = [];
    let atClose: QueueStats | undefined;
    const driver: JobDriver = {
      ...base,
      async nack(jobId: string, options: NackOptions): Promise<boolean> {
        nacks.push(options);
        return base.nack(jobId, options);
      },
      async close(): Promise<void> {
        [atClose] = await base.stats();
      },
    };
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish = (): void => undefined;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    job<{ n: number }>({
      tenant: 'none',
      name: 'bootJob',
      input: passthrough<{ n: number }>(),
      idempotencyKey: ({ n }) => `boot:${n}`,
      retry: { attempts: 1, jitter: 'none' },
      run: async () => {
        started();
        await finished;
      },
    });
    await driver.enqueue({
      name: 'bootJob',
      queue: 'default',
      input: { n: 1 },
      idempotencyKey: 'boot:1',
      maxAttempts: 1,
    });

    const before = sigtermListeners();
    const codes: number[] = [];
    let stateAfterSignal: string | undefined;
    const booted = await holdWhileBooting(
      'probe',
      async () => {
        const worker: Worker = jobWorker({ driver, context, pollIntervalMs: 1 });
        worker.start();
        await running;
        // The signal, as the kernel delivers it: to whatever listens. Before the fix nothing did
        // yet — the handlers were installed after this function returned.
        process.emit('SIGTERM', 'SIGTERM');
        stateAfterSignal = lifecycleState();
        // The rest of a slow boot — the island build, the replicator, the live feed — as turns the
        // drain already under way runs through: a count of turns, never a duration.
        for (let left = 20; left > 0; left -= 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        return { stop: () => worker.stop() };
      },
      { exit: (code) => codes.push(code) },
    );
    await booted.hold();
    finish();

    expect(stateAfterSignal).toBe('draining');
    // Handed back uncounted at the cut-off, so the replacement claims it at once.
    expect(nacks.map((nack) => nack.countsAsAttempt)).toEqual([false]);
    expect(atClose?.ready).toBe(1);
    expect(codes).toEqual([0]);
    expect(sigtermListeners()).toBe(before);
  });

  test('a boot that fails gives the handlers back and rethrows its own error', async () => {
    const before = sigtermListeners();
    const refusal = new Error('the boot refused');

    const outcome = await holdWhileBooting('probe', () => Promise.reject(refusal)).catch(
      (error: unknown) => error,
    );

    expect(outcome).toBe(refusal);
    expect(sigtermListeners()).toBe(before);
  });

  // Prod, twice in a week: a rollout superseded a pod still booting, the SIGTERM began the drain,
  // and the boot then reached `markReady()` — `X_LIFECYCLE_DRAINED` with a stack trace and a
  // non-zero exit, for a pod doing exactly what it was told. A boot the drain interrupted is a
  // clean stop: one info line, exit 0.
  test('a boot the drain interrupted exits 0 with one info line, not a stack trace', async () => {
    configureLifecycle({ deadlineMs: 200 });
    const before = sigtermListeners();
    const codes: number[] = [];
    const lines: string[] = [];
    const releaseLogSink = installLogSink((line) => {
      lines.push(line);
    });
    try {
      await holdWhileBooting(
        'probe',
        async () => {
          process.emit('SIGTERM', 'SIGTERM');
          // The rest of the boot, reaching the server's `start()`.
          markReady();
          return { stop: async () => undefined };
        },
        { exit: (code) => codes.push(code) },
      ).catch(() => undefined);
    } finally {
      releaseLogSink();
    }

    expect(codes).toEqual([0]);
    const interrupted = lines.filter((line) => line.includes('boot interrupted by shutdown'));
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]).toContain('"level":"info"');
    expect(interrupted[0]).toContain('X_LIFECYCLE_DRAINED');
    expect(lines.some((line) => line.includes('"level":"error"'))).toBe(false);
    expect(sigtermListeners()).toBe(before);
  });

  // A stop that landed while a failed boot was closing its pool: exit 0 is right, it was asked for,
  // but `code: uncoded` was all the log ever said of the failure.
  test('an interrupted boot`s line says the error it met', async () => {
    configureLifecycle({ deadlineMs: 200 });
    const refusal = new TypeError('the tenant table is missing');
    const codes: number[] = [];
    const lines: string[] = [];
    const releaseLogSink = installLogSink((line) => {
      lines.push(line);
    });
    try {
      await holdWhileBooting(
        'probe',
        async () => {
          process.emit('SIGTERM', 'SIGTERM');
          throw refusal;
        },
        { exit: (code) => codes.push(code) },
      ).catch(() => undefined);
    } finally {
      releaseLogSink();
    }
    const [line = '', ...more] = lines.filter((one) => one.includes('interrupted by shutdown'));
    expect(more).toEqual([]);
    expect(JSON.parse(line)).toMatchObject({
      level: 'info',
      code: 'uncoded',
      error: 'TypeError: the tenant table is missing',
    });
    expect(codes).toEqual([0]);
  });

  // The web role's `stop()` IS a drain, so a boot that threw after that role was up unwound into one:
  // `ROLE=web` exited 0 for a boot that had failed, and its error was printed nowhere.
  test('a boot whose own unwinding drained is refused by its error, and never exits 0', async () => {
    const before = sigtermListeners();
    const codes: number[] = [];
    const refusal = new TypeError('a later step refused');
    const outcome = await holdWhileBooting(
      'probe',
      async () => {
        await drain('manual');
        throw refusal;
      },
      { exit: (code) => codes.push(code) },
    ).catch((error: unknown) => error);
    expect(outcome).toBe(refusal);
    expect(codes).toEqual([]);
    expect(sigtermListeners()).toBe(before);
  });

  // A web pod's drain waits out its readiness grace before the first hook runs: the boot meets the
  // stop in there, before any hook could have told it who asked.
  test('a boot stopped inside the readiness grace is an interrupted one, exit 0', async () => {
    configureLifecycle({ deadlineMs: 200, readinessGraceMs: 30 });
    const codes: number[] = [];
    await holdWhileBooting(
      'probe',
      async () => {
        process.emit('SIGTERM', 'SIGTERM');
        markReady();
        return { stop: async () => undefined };
      },
      { exit: (code) => codes.push(code) },
    ).catch(() => undefined);
    expect(codes).toEqual([0]);
  });

  test('a boot that fails with no drain under way still rethrows, and never exits 0', async () => {
    const codes: number[] = [];
    const refusal = new TypeError('the boot refused');
    const outcome = await holdWhileBooting('probe', () => Promise.reject(refusal), {
      exit: (code) => codes.push(code),
    }).catch((error: unknown) => error);
    expect(outcome).toBe(refusal);
    expect(codes).toEqual([]);
  });

  test('a boot with no signal returns the app, and the hold waits for a shutdown', async () => {
    let stopped = 0;
    const booted = await holdWhileBooting('probe', async () => ({
      stop: async () => {
        stopped += 1;
      },
      role: 'worker',
    }));

    expect(booted.app.role).toBe('worker');
    expect(stopped).toBe(0);
    const held = booted.hold();
    process.emit('SIGTERM', 'SIGTERM');
    await held;
    expect(stopped).toBe(1);
  });
});

// The interrupted boot's exit was a literal 0 even when the drain it waited on had ABANDONED a hook
// at the deadline — the platform recorded a clean stop over a half-done write. It is the drain's
// own answer (`drainExitCode`), exactly as the hold's ordinary exit is.
describe('an interrupted boot exits what the drain says', () => {
  test('a hook overrunning the deadline during boot exits 70, never 0', async () => {
    configureLifecycle({ deadlineMs: 20, readinessGraceMs: 0 });
    onShutdown('slow-flush', () => new Promise<void>(() => {}), { phase: 'close' });
    const codes: number[] = [];
    const releaseLogSink = installLogSink(() => {});
    try {
      await holdWhileBooting(
        'probe',
        async () => {
          process.emit('SIGTERM', 'SIGTERM');
          markReady();
          return { stop: async () => undefined };
        },
        { exit: (code) => codes.push(code) },
      ).catch(() => undefined);
    } finally {
      releaseLogSink();
    }
    expect(codes).toEqual([70]);
  }, 30_000);
});
