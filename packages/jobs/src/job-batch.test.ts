// A batch on the memory driver, and what `jobBatch` refuses.

import { describe, expect, test } from 'bun:test';
import { ctxOf, frozenClock } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { JobDriver } from './driver';
import { installJobDriver, jobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import type { JobRunArgs } from './job';
import { getJob, job, resetJobs } from './job';
import { BATCH_LOOK_MAX_MS, jobBatch } from './job-batch';
import { batches } from './job-batch-fixture';
import { JOB_TALLY_ERROR_CHARS } from './job-tally';

const clock = frozenClock('2026-12-29T00:00:00.000Z');

describe('a batch of jobs', () => {
  batches('memory', {
    clock,
    driver: () => Promise.resolve(memoryJobDriver({ clock })),
    elapse: (ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
    purge: async (driver, id) => void (await driver.introspect?.remove(id)),
  });

  const child = () =>
    job({
      ...{ name: 'child', tenant: 'none', input: t.object({ part: t.string }) },
      idempotencyKey: ({ part }) => part,
      retry: { attempts: 1 },
      run: () => Promise.resolve(),
    });

  /** One attempt of a job whose body is `run`. */
  const attempt = async (
    run: (args: JobRunArgs<{ readonly part: string }>) => Promise<unknown>,
    over: Partial<JobDriver> = {},
    declared: { readonly stepOutputMax?: number } = {},
  ) => {
    const driver: JobDriver = { ...memoryJobDriver({ clock }), ...over };
    installJobDriver(driver);
    const handle = job({
      ...{ name: 'parent', tenant: 'none', input: t.object({ part: t.string }), ...declared },
      idempotencyKey: ({ part }) => part,
      retry: { attempts: 5 },
      run,
    });
    await handle.enqueue({ part: 'k' });
    const [claimed] = await driver.claim({
      ...{ queues: ['default'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w' },
    });
    if (claimed === undefined) return expect.unreachable('the row was claimable');
    const ctx = ctxOf({ role: 'worker', buildId: 'test' });
    const execution = await executeJob({ driver, claimed, handle, ctx, clock });
    return { execution, waiting: (await driver.stats())[0]?.ready ?? 0 };
  };

  test('called outside a job, or inside a step, it is refused with the edit', async () => {
    const sends = child();
    await expect(jobBatch('all', sends, [{ part: 'a' }])).rejects.toMatchObject({
      code: 'X_JOB_DECLARATION_INVALID',
      fix: expect.stringContaining('child.enqueueMany(inputs)'),
    });
    const { execution, waiting } = await attempt(({ step }) =>
      step.run('fan-out', () => jobBatch('all', sends, [{ part: 'a' }])),
    );
    expect(execution).toMatchObject({
      outcome: 'dead-lettered',
      code: 'X_JOB_DECLARATION_INVALID',
    });
    expect(execution.error).toContain('step "fan-out"');
    expect(waiting).toBe(0);
  });

  test('beside a sleep of weeks and another batch, the run still wakes to look', async () => {
    const sends = child();
    const { execution, waiting } = await attempt(({ step }) =>
      Promise.all([
        step.sleep('30d'),
        jobBatch('some', sends, [{ part: 'a' }]),
        jobBatch('more', sends, [{ part: 'b' }]),
      ]),
    );
    expect(execution.outcome).toBe('suspended');
    expect(execution.resumeAt).toBe(clock.now().getTime() + 1_000);
    expect(waiting).toBe(2);
  });

  test('a run that would wait for itself is refused, not parked for good', async () => {
    const { execution, waiting } = await attempt(async () => {
      const self = getJob('parent') ?? expect.unreachable('it is running');
      await jobBatch('all', self, [{ part: 'other' }, { part: 'k' }]);
    });
    // Nor is the one beside it: it would run with nobody waiting.
    expect(waiting).toBe(0);
    expect(execution).toMatchObject({
      outcome: 'dead-lettered',
      code: 'X_JOB_DECLARATION_INVALID',
    });
    expect(execution.error).toContain('wait for itself');
  });

  test('ids past the declared stepOutputMax are refused before a job is sent', async () => {
    const sends = child();
    const inputs = [{ part: 'a' }, { part: 'b' }];
    const small = await attempt(() => jobBatch('all', sends, inputs), {}, { stepOutputMax: 20 });
    expect(small.execution).toMatchObject({ code: 'X_STEP_OUTPUT_TOO_LARGE' });
    expect(small.waiting).toBe(0);
  });

  test('what is refused for its size is refused before a job is sent, whatever the store says after', async () => {
    const inputs = Array.from({ length: 40 }, (_, at) => ({ part: `p${at}` }));
    // Every key is held by a run a cancel is undoing: no job of the batch has a row yet.
    const tally: JobDriver['tally'] = (ids) =>
      Promise.resolve({ done: 0, failed: 0, cancelled: 0, live: 0, missing: ids, endings: [] });
    const behind: JobDriver['behind'] = (_name, ids) => Promise.resolve(ids);
    const sized = (stepOutputMax: number) => {
      resetJobs();
      const sends = child();
      return attempt(() => jobBatch('all', sends, inputs), { tally, behind }, { stepOutputMax });
    };
    const asked = Number(/answered (\d+) bytes/.exec((await sized(20)).execution.error ?? '')?.[1]);
    expect(asked).toBeGreaterThan(40 * 16);
    const under = await sized(asked - 1);
    expect(under.execution).toMatchObject({ code: 'X_STEP_OUTPUT_TOO_LARGE' });
    expect(under.waiting).toBe(0);
    const exact = await sized(asked);
    expect(exact.execution.outcome).toBe('suspended');
    expect(exact.waiting).toBe(40);
  });

  // `stepOutputMax` is about what a body's own step answers: the wait's record is the framework's, and
  // bounded by itself (`JOB_TALLY_ENDINGS`, `JOB_TALLY_ERROR_CHARS`).
  test('a failure is answered in full, however small the declared stepOutputMax', async () => {
    const sends = child();
    const error = 'x'.repeat(JOB_TALLY_ERROR_CHARS);
    const tally: JobDriver['tally'] = ([id = '']) =>
      Promise.resolve({
        ...{ done: 0, failed: 1, cancelled: 0, live: 0, missing: [] },
        endings: [{ id, key: 'a', state: 'dead', error }],
      });
    let answered: unknown;
    const { execution } = await attempt(
      async () => {
        answered = await jobBatch('all', sends, [{ part: 'a' }]);
      },
      { tally },
      { stepOutputMax: 256 },
    );
    expect(execution.outcome).toBe('completed');
    expect(answered).toMatchObject({ failed: 1, failures: [{ error }] });
  });

  test('sent, and the record of that lost on its way back: a job finished and deleted since is not sent again', async () => {
    const reset = () => Promise.reject(new TypeError('connection reset'));
    for (const how of ['put with the jobs', 'put behind them'] as const) {
      resetJobs();
      const store = memoryJobDriver({ clock });
      const over: Partial<JobDriver> =
        how === 'put with the jobs'
          ? { enqueueMany: (...sent) => store.enqueueMany(...sent).then(reset) }
          : {
              // A wrapper that knows one argument.
              enqueueMany: (requests) => store.enqueueMany(requests),
              steps: {
                ...store.steps,
                put: async (record, by) => {
                  await store.steps.put(record, by);
                  const { queued = [] } = (record.output ?? {}) as { queued?: readonly string[] };
                  if (record.status === 'started' && queued.length > 0) await reset();
                },
              },
            };
      const sends = child();
      const run = () => jobBatch('all', sends, [{ part: 'a' }]);
      const { execution } = await attempt(run, { ...store, ...over });
      expect(execution.outcome).toBe('retried');
      const [sent] = (await store.introspect?.list({ name: 'child' })) ?? [];
      await store.introspect?.remove(sent?.id ?? '');
      clock.advance(60_000);
      const [claimed] = await store.claim({
        ...{ queues: ['default'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w' },
      });
      if (claimed === undefined) return expect.unreachable('the retry was due');
      const handle = getJob('parent') ?? expect.unreachable('it is declared');
      const ctx = ctxOf({ role: 'worker', buildId: 'test' });
      const again = await executeJob({ driver: store, claimed, handle, ctx, clock });
      expect(again).toMatchObject({ outcome: 'completed', result: { total: 1, gone: 1 } });
      expect(await store.introspect?.list({ name: 'child' })).toEqual([]);
    }
  });

  // Its ids are known only from the send's answer: refused for their size then, they left jobs at work
  // and the job that waits for them dead.
  test('ids of another form that come with the answer are kept, whatever their size', async () => {
    const live: string[] = [];
    const over: Partial<JobDriver> = {
      enqueueMany: (requests) =>
        Promise.resolve(
          requests.map((_, at) => {
            const id = `queue/${'x'.repeat(100)}/${at}`;
            live.push(id);
            return { id, runId: id, deduped: false };
          }),
        ),
      tally: (ids) => {
        const none = { done: 0, failed: 0, cancelled: 0, missing: [], endings: [] };
        return Promise.resolve({ ...none, live: ids.filter((id) => live.includes(id)).length });
      },
    };
    const inputs = Array.from({ length: 5 }, (_, at) => ({ part: `p${at}` }));
    const run = () => jobBatch('all', child(), inputs);
    const { execution } = await attempt(run, over, { stepOutputMax: 300 });
    expect(execution.outcome).toBe('suspended');
    expect(live).toHaveLength(5);
  });

  test('a job is waited for under whatever id the driver gives it', async () => {
    // Its own, another caller's in capitals, and one of this package: no two of one form.
    const held = '0190A0A0-0000-7000-8000-0000000000A1';
    const asked: (readonly string[])[] = [];
    const over: Partial<JobDriver> = {
      holderIds: (requests) =>
        Promise.resolve(requests.map((_, at) => (at === 1 ? held : undefined))),
      enqueueMany: (requests) =>
        Promise.resolve(
          requests.map(({ id = '' }, at) => {
            const own = at === 0 ? 'child-1' : id;
            return { id: own, runId: own, deduped: false };
          }),
        ),
      tally: (ids) => {
        asked.push(ids);
        return Promise.resolve({
          ...{ done: 0, failed: 0, cancelled: 0, missing: [], endings: [], live: ids.length },
        });
      },
    };
    const sends = child();
    const inputs = [{ part: 'a' }, { part: 'b' }, { part: 'c' }];
    const { execution } = await attempt(() => jobBatch('all', sends, inputs), over);
    expect(execution.outcome).toBe('suspended');
    const [sent, looked] = asked;
    expect(sent?.slice(0, 2)).toEqual(['child-1', held]);
    expect(looked).toEqual(sent ?? []);
  });

  test('ids of another form past the ceiling are refused before a job is sent', async () => {
    const holderIds: JobDriver['holderIds'] = (requests) =>
      Promise.resolve(requests.map((_, at) => `queue/${'x'.repeat(100)}/${at}`));
    const inputs = Array.from({ length: 5 }, (_, at) => ({ part: `p${at}` }));
    const sized = (stepOutputMax: number) => {
      resetJobs();
      return attempt(() => jobBatch('all', child(), inputs), { holderIds }, { stepOutputMax });
    };
    const small = await sized(300);
    expect(small.execution).toMatchObject({ code: 'X_STEP_OUTPUT_TOO_LARGE' });
    expect(small.waiting).toBe(0);
  });

  test('a name one of its steps shares with another step is refused before a job is sent', async () => {
    const taken: Record<string, (args: JobRunArgs<{ readonly part: string }>) => Promise<unknown>> =
      {
        'mail:enqueue': () => jobBatch('mail:enqueue', getJob('child') ?? child(), []),
        mail: ({ step }) => step.run('mail', () => 1),
      };
    for (const [name, take] of Object.entries(taken)) {
      const sends = child();
      const { execution, waiting } = await attempt(async (args) => {
        await take(args);
        await jobBatch('mail', sends, [{ part: 'a' }]);
      });
      expect(execution).toMatchObject({ outcome: 'dead-lettered', code: 'X_STEP_DUPLICATE' });
      expect(execution.error).toContain(`"${name}"`);
      // Sent, it would run with nobody waiting for it.
      expect(waiting).toBe(0);
      resetJobs();
    }
  });

  test('two batches of which one is named as a step of the other: neither order sends for the second', async () => {
    for (const names of [
      ['mail', 'mail:enqueue'],
      ['mail:enqueue', 'mail'],
    ] as const) {
      const sends = child();
      const { execution, waiting } = await attempt(async () => {
        await jobBatch(names[0], sends, []);
        await jobBatch(names[1], sends, [{ part: 'a' }]);
      });
      expect(execution).toMatchObject({ outcome: 'dead-lettered', code: 'X_STEP_DUPLICATE' });
      expect(waiting).toBe(0);
      resetJobs();
    }
  });

  test('inputs too large to keep on record are refused before a job is sent', async () => {
    const sends = child();
    const page = 'x'.repeat(1_048_576);
    const inputs = Array.from({ length: 33 }, (_, at) => ({ part: `${at}${page}` }));
    const { execution, waiting } = await attempt(() => jobBatch('all', sends, inputs));
    expect(execution).toMatchObject({
      outcome: 'dead-lettered',
      code: 'X_JOB_DECLARATION_INVALID',
    });
    expect(execution.error).toContain('33554432');
    expect(waiting).toBe(0);
  });

  test('a driver that cannot say what became of a job refuses the batch', async () => {
    const sends = child();
    const inputs = [{ part: 'a' }];
    const bare = await attempt(() => jobBatch('all', sends, inputs), { tally: undefined } as never);
    expect(bare.execution).toMatchObject({ code: 'X_JOB_INTROSPECTION_UNSUPPORTED' });
    expect(bare.waiting).toBe(0);
  });

  test('eventPoll makes the looks more frequent, and never rarer than five minutes', async () => {
    for (const { eventPoll, most } of [
      { eventPoll: '10m', most: BATCH_LOOK_MAX_MS },
      { eventPoll: '1m', most: 60_000 },
    ] as const) {
      resetJobs();
      const driver = memoryJobDriver({ clock });
      installJobDriver(driver);
      const sends = child();
      const handle = job({
        ...{ name: 'parent', queue: 'parent', tenant: 'none', input: t.object({}), eventPoll },
        idempotencyKey: () => 'k',
        retry: { attempts: 1 },
        run: async () => void (await jobBatch('all', sends, [{ part: 'a' }])),
      });
      await handle.enqueue({});
      let next: number | undefined;
      for (let looks = 0; looks < 2; looks += 1) {
        const [claimed] = await driver.claim({
          ...{ queues: ['parent'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w' },
        });
        if (claimed === undefined) return expect.unreachable('the row was claimable');
        const ctx = ctxOf({ role: 'worker', buildId: 'test' });
        ({ resumeAt: next } = await executeJob({ driver, claimed, handle, ctx, clock }));
        // A tenth of a day is past every maximum.
        if (looks === 0) clock.advance(86_400_000);
      }
      expect((next ?? 0) - clock.now().getTime()).toBe(most);
    }
  });

  // Redis goes over every run of the fleet that something waits behind to answer it.
  test('which jobs wait behind a cancelled run is asked until each has a row, and no longer', async () => {
    const driver = memoryJobDriver({ clock });
    let started = false;
    let asked = 0;
    installJobDriver({
      ...driver,
      behind: (_name, ids) => {
        asked += 1;
        return Promise.resolve(ids);
      },
      tally: (ids) =>
        Promise.resolve({
          ...{ done: 0, failed: 0, cancelled: 0, endings: [] },
          ...(started ? { live: ids.length, missing: [] } : { live: 0, missing: ids }),
        }),
    });
    const sends = child();
    const handle = job({
      ...{ name: 'parent', queue: 'parent', tenant: 'none', input: t.object({}) },
      idempotencyKey: () => 'k',
      retry: { attempts: 1 },
      run: async () => void (await jobBatch('all', sends, [{ part: 'a' }])),
    });
    await handle.enqueue({});
    const look = async () => {
      const on = jobDriver() ?? expect.unreachable('it is installed');
      const [claimed] = await on.claim({
        ...{ queues: ['parent'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w' },
      });
      if (claimed === undefined) return expect.unreachable('the row was claimable');
      const ctx = ctxOf({ role: 'worker', buildId: 'test' });
      const { outcome } = await executeJob({ driver: on, claimed, handle, ctx, clock });
      clock.advance(60_000);
      return outcome;
    };
    expect([await look(), asked]).toEqual(['suspended', 1]);
    started = true;
    expect([await look(), await look(), asked]).toEqual(['suspended', 'suspended', 1]);
  });

  test('a row deleted under the batch has ended: it is counted gone, and holds nothing up', async () => {
    const driver = memoryJobDriver({ clock });
    installJobDriver(driver);
    const sends = child();
    let answered: unknown;
    const handle = job({
      ...{ name: 'parent', queue: 'parent', tenant: 'none', input: t.object({}) },
      idempotencyKey: () => 'k',
      retry: { attempts: 1 },
      run: async () => {
        answered = await jobBatch('all', sends, [{ part: 'a' }]);
      },
    });
    await handle.enqueue({});
    const run = async () => {
      const [claimed] = await driver.claim({
        ...{ queues: ['parent'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w' },
      });
      if (claimed === undefined) return expect.unreachable('the row was claimable');
      return executeJob({ driver, claimed, handle, ctx: ctxOf({ role: 'worker' }), clock });
    };
    expect((await run()).outcome).toBe('suspended');
    await driver.introspect?.removeMany({ state: 'ready', name: 'child' });
    clock.advance(5_000);
    expect((await run()).outcome).toBe('completed');
    expect(answered).toMatchObject({ total: 1, completed: 0, gone: 1, unfinished: 0 });
  });
});
