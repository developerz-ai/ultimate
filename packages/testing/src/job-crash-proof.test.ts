// `crashProof` on the probe's job, killed for real: three steps and a call out between the first
// two. Killed after `charge` or before the ack, the call out is made twice — red; after `create`, the
// dead attempt never reached it — green. Wrapped in a step it is green everywhere. A lost answer
// is read back for a step that ran, and reported when a body replays over it, never red; a kill inside
// `once` ends unknown, never as a divergence.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ErrorReporter } from '@ultimat3/core';
import { errorFingerprint, installedErrorReporter, resetErrorReporting } from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import type { JobHandle } from '@ultimat3/jobs';
import { job, t } from '@ultimat3/jobs';
import { crashProof } from './job-crash-proof';
import { captureNetwork, mockFetch, restoreCapturedNetwork } from './sealed-network';

interface Order {
  readonly id: string;
}

let minted = 0;
const named = (stem: string): string => {
  minted += 1;
  return `crash-proof-${stem}-${String(minted)}`;
};

const call = (path: string): Promise<Response> =>
  fetch(`https://pay.example/${path}`, { method: 'POST' });

type Body = Parameters<JobHandle<Order>['run']>[0];

const declare = (
  stem: string,
  run: (args: Body) => Promise<unknown>,
  extra: { readonly compensates?: boolean; readonly attempts?: number } = {},
): JobHandle<Order> =>
  job<Order>({
    name: named(stem),
    input: t.object({ id: t.string }),
    tenant: 'none',
    idempotencyKey: (input) => `order:${input.id}`,
    retry: { attempts: extra.attempts ?? 3, backoff: 'fixed', delay: 0, jitter: 'none' },
    ...(extra.compensates === true ? { compensates: true } : {}),
    run,
  });

let network = captureNetwork();
beforeEach(() => {
  network = captureNetwork();
  mockFetch(/^https:\/\/pay\.example\//, () => new Response('{}'));
});
afterEach(() => {
  restoreCapturedNetwork(network);
});

const ORDER = { id: 'o-1' };

// Foreign failures handed to a step body: test input, never a verdict.
const PROVIDER_REFUSED = new TypeError('the provider refused');
const PROVIDER_TIMED_OUT = new TypeError('the provider timed out');

describe('crashProof: every boundary of the probe job, killed', () => {
  test('a call out between two steps is made twice when killed after it — and only then', async () => {
    const probe = declare('probe', async ({ step }) => {
      await step.run('create', () => 'created');
      await call('audit');
      await step.run('charge', async () => (await call('charge')).status);
      await step.run('mail', async () => (await call('receipt')).status);
    });
    const report = await crashProof(probe, ORDER);

    expect(report.boundaries.map((one) => one.at)).toEqual(['create', 'charge', 'mail', 'ack']);
    expect(report.boundaries.every((one) => one.state === 'done')).toBe(true);
    const diverged = report.divergences.map((one) => [one.boundary, one.effect, one.killed]);
    expect(diverged).toEqual([
      ['charge', 'network:POST pay.example/audit', 2],
      ['mail', 'network:POST pay.example/audit', 2],
      ['ack', 'network:POST pay.example/audit', 2],
    ]);
    const error = report.divergences[0]?.error;
    expect(error).toBeUltimateError('X_JOB_CRASH_DIVERGED');
    expect(error?.cause).toContain('after step "create"');
    expect(error?.fix).toStartWith('step.run(');
  });

  test('moved into a step, the same job is green at every boundary', async () => {
    const wrapped = declare('wrapped', async ({ step }) => {
      await step.run('create', () => 'created');
      await step.run('audit', async () => (await call('audit')).status);
      await step.run('charge', async () => (await call('charge')).status);
    });
    const report = await crashProof(wrapped, ORDER);
    expect(report.boundaries).toHaveLength(4);
    expect(report.divergences).toEqual([]);
  });

  test('a read outside a step is not an effect', async () => {
    const reads = declare('reads', async ({ step, input }) => {
      const seen = new Map([[input.id, 1]]).get(input.id);
      await step.run('charge', async () => (await call(`charge/${String(seen)}`)).status);
    });
    expect((await crashProof(reads, ORDER)).divergences).toEqual([]);
  });

  // It asserted one rerun until 2026-12-23. The rule that ended it is the step writer's
  // (`packages/jobs/src/steps-write.ts`): a completed step whose write got no answer is READ BACK, and
  // found, so the charge is made once. A rerun now takes a store that lost the read as well.
  test('a lost answer no longer reruns the step it lost: the record is read back', async () => {
    const charged = declare('lost', async ({ step }) => {
      await step.run('charge', async () => (await call('charge')).status);
    });
    const report = await crashProof(charged, ORDER);
    expect(report.divergences).toEqual([]);
    expect(report.boundaries.map((one) => one.at)).toEqual(['charge', 'ack']);
    expect(report.reruns).toEqual([]);
  });

  test('a lost sleep record replays the body: its call outside a step is a rerun, reported', async () => {
    const sleeping = declare('lost-sleep', async ({ step }) => {
      await call('ping');
      await step.sleep('1h');
    });
    expect((await crashProof(sleeping, ORDER)).reruns).toContainEqual({
      boundary: 'sleep:1h (sleeping)',
      effect: 'network:POST pay.example/ping',
      clean: 2,
      rerun: 3,
    });
  });

  test('a kill inside a once step ends X_STEP_OUTCOME_UNKNOWN, with fn run at most once', async () => {
    const once = declare('once', async ({ step }) => {
      await step.run('charge', async () => (await call('charge')).status, { once: true });
    });
    const report = await crashProof(once, ORDER);
    const started = report.boundaries.find((one) => one.at === 'charge (started)');
    expect(started).toMatchObject({ state: 'dead', code: 'X_STEP_OUTCOME_UNKNOWN' });
    expect(report.divergences).toEqual([]);
  });

  // A step that fails after its call out runs again on every retry, and a kill that spends an
  // attempt makes it run FEWER times. Neither is a call "outside every step": the queue's lease
  // accounting is not the app's defect, and naming no step sent the author to the wrong line.
  test('a failing step’s call out is attributed to that step; a kill that spends an attempt is not red', async () => {
    const failing = declare(
      'failing',
      async ({ step }) => {
        await step.run('load', () => 'loaded');
        await step.run('charge', async () => {
          await call('charge');
          return Promise.reject(PROVIDER_REFUSED);
        });
      },
      { attempts: 3 },
    );
    const report = await crashProof(failing, ORDER);
    expect(report.boundaries.map((one) => one.at)).toContain('charge (failed)');
    expect(report.divergences).toEqual([]);
  });

  test('a step body that makes its call more often when killed names the step it is inside', async () => {
    let sent = 0;
    const flaky = declare('inside', async ({ step }) => {
      await step.run('charge', async () => {
        sent += 1;
        await call('charge');
        // Planted: every second attempt fails after the call, so a replay sends it again.
        if (sent % 2 === 0) return Promise.reject(PROVIDER_TIMED_OUT);
        return 'charged';
      });
    });
    const report = await crashProof(flaky, ORDER);
    const [first] = report.divergences;
    expect(first?.inside).toBe('charge');
    expect(first?.error.cause).toContain('inside step "charge"');
    expect(first?.error.cause).not.toContain('outside every step');
  });

  test('a job with no step has one boundary, the ack', async () => {
    const bare = declare('bare', async () => {
      await call('charge');
    });
    const report = await crashProof(bare, ORDER);
    expect(report.boundaries.map((one) => one.at)).toEqual(['ack']);
    expect(report.divergences.map((one) => one.effect)).toEqual([
      'network:POST pay.example/charge',
    ]);
  });
});

describe('crashProof: what the process reports is not the job’s effect', () => {
  afterEach(() => {
    resetErrorReporting();
  });

  test('an error sink that enqueues once per new group is neither attributed nor fed', async () => {
    // The shape of `errorGroupsSink` + an app's `onNewGroup`: a store that outlives one run, so
    // whichever run reports a group first enqueues and every later one does not.
    const issue = job<{ fingerprint: string }>({
      name: named('issue'),
      input: t.object({ fingerprint: t.string }),
      tenant: 'none',
      idempotencyKey: ({ fingerprint }) => `issue:${fingerprint}`,
      retry: { attempts: 1, backoff: 'fixed', delay: 0, jitter: 'none' },
      run: async () => undefined,
    });
    const seen = new Set<string>();
    const sink: ErrorReporter = {
      report: (report) => {
        const fingerprint = errorFingerprint(report);
        if (seen.has(fingerprint)) return;
        seen.add(fingerprint);
        void issue.enqueue({ fingerprint });
      },
    };
    installErrorReporter(sink);
    const once = declare('reported', async ({ step }) => {
      await step.run('charge', async () => (await call('charge')).status, { once: true });
    });

    const report = await crashProof(once, ORDER);

    // Killed inside `once`, the run dead-letters X_STEP_OUTCOME_UNKNOWN and is reported: the body
    // made nothing twice, and the sink's enqueue — keyed by fingerprint — is no double effect.
    expect(report.boundaries).toContainEqual(
      expect.objectContaining({ at: 'charge (started)', code: 'X_STEP_OUTCOME_UNKNOWN' }),
    );
    expect(report.divergences).toEqual([]);
    // A planted death is the proof's, never the app's: none reaches its store, and it is put back.
    expect(seen.size).toBe(0);
    expect(installedErrorReporter()).toBe(sink);
  });
});

describe('crashProof: a compensating job, failed for good and killed while it unwinds', () => {
  const saga = (undo: () => Promise<unknown>, attempts = 1) =>
    declare(
      'saga',
      async ({ step }) => {
        await step.run('reserve', async () => (await call('reserve')).status, {
          compensate: async () => {
            await call('release');
          },
        });
        await step.run('charge', async () => (await call('charge')).status, {
          compensate: async () => {
            await undo();
          },
        });
      },
      { compensates: true, attempts },
    );

  test('each compensator runs once, last in first out, at every boundary', async () => {
    const report = await crashProof(
      saga(() => call('refund')),
      ORDER,
    );
    const unwound = report.boundaries.filter((one) => one.mode === 'forced-fail');
    expect(unwound.map((one) => one.at)).toEqual([
      'reserve',
      'charge',
      'unwinding',
      'compensate:charge',
      'compensate:reserve',
      'nack',
    ]);
    expect(report.divergences).toEqual([]);
    // Killed after its last step, on its only try: it had finished, and nothing is undone.
    const finished = report.boundaries.filter((one) => one.mode === 'clean');
    expect(finished.map((one) => [one.at, one.state])).toEqual([
      ['reserve', 'dead'],
      ['charge', 'done'],
      ['ack', 'done'],
    ]);
  });

  test('a job with tries left is failed on each of them, and undone after the last', async () => {
    const report = await crashProof(
      saga(() => call('refund'), 3),
      ORDER,
    );
    const unwound = report.boundaries.filter((one) => one.mode === 'forced-fail');
    // The first `nack` hands the row back, the last buries it, and the undoing lies between them: a
    // run undone after its first failure has one `nack`, at the end.
    expect(unwound.map((one) => [one.at, one.state])).toEqual([
      ['reserve', 'dead'],
      ['charge', 'dead'],
      ['nack', 'dead'],
      ['unwinding', 'dead'],
      ['compensate:charge', 'dead'],
      ['compensate:reserve', 'dead'],
      ['nack', 'dead'],
    ]);
    // Three in the clean run, and in the failed one a `nack` per try: the middle one is crossed,
    // and shares its kill with the first (`job-crash-points.ts`).
    expect(report.crossed).toBe(3 + 5 + 3);
    expect(report.divergences).toEqual([]);
  });

  test('a compensator that makes its effect twice is red', async () => {
    let refunds = 0;
    const report = await crashProof(
      saga(async () => {
        refunds += 1;
        await call('refund');
        // Planted: every second refund fails after it was sent, so the retry sends it again.
        if (refunds % 2 === 0) await Promise.reject(new Error('the refund provider timed out'));
      }),
      ORDER,
    );
    expect(report.divergences.map((one) => one.effect)).toContain(
      'network:POST pay.example/refund',
    );
  });
});
