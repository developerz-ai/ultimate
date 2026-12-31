// `requeue` — `x jobs retry` — on both drivers. It re-armed ANY row: a RUNNING job came back
// `ready` with `claimed_by` still set, so a second worker claimed it and it ran twice; and a `done`
// job whose idempotency key a live job now holds raised a raw 23505 on pg while memory accepted it
// and ended with two live rows for one key. `fromStep` dropped only the named step, although the
// contract says "from that step onward", so later steps replayed results from the old run.

import { describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { frozenClock } from '@ultimat3/core';
import type { JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import { postgresJobDriver } from './driver-pg';
import { SQL_JOB_REQUEUE } from './driver-pg-jobs-sql';
import { UNWINDING_STEP } from './errors-saga';
import { droppedOnRequeue } from './requeue-steps';
import type { StepStore } from './steps';
import { memoryStepStore } from './steps-memory';

/** One attempt; `nack(…, { deadLetter: true })` puts it where `x jobs retry` exists for. */
const enqueue = (driver: JobDriver, key: string) =>
  driver.enqueue({
    name: 'sync',
    queue: 'default',
    input: {},
    idempotencyKey: key,
    maxAttempts: 1,
  });

const claimOne = (driver: JobDriver) =>
  driver.claim({ queues: ['default'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w1' });

/** What a step store of the app's own answers: input to the driver, never a test's verdict. */
class StoreAway extends Error {
  override readonly name = 'StoreAway';
  override readonly message = 'the store is away';
}

const codeOf = async (work: Promise<unknown>): Promise<string | undefined> =>
  work.then(
    () => undefined,
    (error: unknown) => (error as { code?: string }).code,
  );

describe('memory: requeue over a step store that takes its time', () => {
  const charged = async (del: StepStore['del']) => {
    const steps = memoryStepStore();
    const driver = memoryJobDriver({ steps: { ...steps, del } });
    const { id, runId } = await enqueue(driver, 'sync:1');
    await claimOne(driver);
    const record = { runId, status: 'completed', startedAt: 1, attempts: 1 } as const;
    await steps.put({ ...record, name: 'charge', output: 'old' });
    await driver.nack(id, { workerId: 'w1', claim: 1, delayMs: 0, deadLetter: true });
    const names = async () => (await steps.list(runId)).map((step) => step.name);
    return { driver, steps, id, runId, names };
  };

  const later = { name: 'reserve', status: 'completed', startedAt: 2, attempts: 1 } as const;

  test('the row is seen to move once its records are gone, and one retry of two moves it', async () => {
    const deleting = Promise.withResolvers<void>();
    const run = await charged(async (runId, name) => {
      await deleting.promise;
      await run.steps.del(runId, name);
    });
    const { driver, id } = run;
    const retry = () => driver.introspect?.requeue(id, { fromStep: 'charge' }) ?? Promise.resolve();
    // The second would delete too, and late: what the run has recorded anew by then.
    const [first, second] = [retry(), codeOf(retry())];
    expect(await second).toBe('X_JOB_NOT_REQUEUEABLE');
    expect((await driver.introspect?.job(id))?.state).toBe('dead');
    expect(await claimOne(driver)).toEqual([]);
    deleting.resolve();
    await first;
    expect(await run.names()).toEqual([]);
    expect((await claimOne(driver)).map((job) => job.id)).toEqual([id]);
  });

  test('an enqueue meanwhile is a job of its own, and the retry is refused by the key it holds', async () => {
    const [asked, deleting] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const { driver, id } = await charged(() => {
      asked.resolve();
      return deleting.promise;
    });
    const retry = codeOf(
      driver.introspect?.requeue(id, { fromStep: 'charge' }) ?? Promise.resolve(),
    );
    await asked.promise;
    const own = await enqueue(driver, 'sync:1');
    expect(own).toMatchObject({ deduped: false });
    deleting.resolve();
    expect(await retry).toBe('X_JOB_DUPLICATE');
    expect((await driver.introspect?.job(id))?.state).toBe('dead');
    expect((await claimOne(driver)).map((job) => job.id)).toEqual([own.id]);
  });

  for (const how of ['rejects', 'throws at the call'] as const) {
    test(`a delete that ${how} leaves the job ended with the earlier steps, and the same retry finishes it`, async () => {
      for (const refused of ['reserve', 'charge']) {
        let down = true;
        const run = await charged((runId, name) => {
          if (!down || name !== refused) return run.steps.del(runId, name);
          if (how === 'rejects') return Promise.reject(new StoreAway());
          throw new StoreAway();
        });
        const { driver, steps, id, runId } = run;
        await steps.put({ ...later, runId });
        const retry = async () => driver.introspect?.requeue(id, { fromStep: 'charge' });
        await expect(retry()).rejects.toThrow('the store is away');
        expect((await driver.introspect?.job(id))?.state).toBe('dead');
        expect(await claimOne(driver)).toEqual([]);
        // The step it was asked to start at goes last: without it, the retry had nowhere to start.
        expect(await run.names()).toEqual(
          refused === 'reserve' ? ['charge', 'reserve'] : ['charge'],
        );
        down = false;
        expect((await retry())?.state).toBe('ready');
        expect(await run.names()).toEqual([]);
      }
    });
  }

  test('stopped at any record of an undone run, the next retry still drops all that was undone', async () => {
    const step = (name: string, startedAt: number, output?: unknown) =>
      ({ runId: 'r', name, status: 'completed', startedAt, attempts: 1, output }) as const;
    const run = [
      ...[step('fetch', 1), step('charge', 2), step('note', 3), step('reserve', 4)],
      step(UNWINDING_STEP, 5, { error: 'stopped', cancelled: true }),
      ...[step('compensate:reserve', 6), step('compensate:charge', 7)],
    ];
    const plan = { cancelled: true };
    const order = droppedOnRequeue(run, plan);
    expect(order).toHaveLength(6);
    for (let gone = 1; gone < order.length; gone += 1) {
      const left = run.filter((one) => !order.slice(0, gone).includes(one.name));
      expect(droppedOnRequeue(left, plan)).toEqual(order.slice(gone));
    }
  });

  // A step and the one behind it often start in one millisecond, and so do the mark and the first undo.
  // A store of an app's own lists those in the order they were written, or by name.
  const undos = ['compensate:charge', 'compensate:reserve'];
  test.each([
    ['as written', [UNWINDING_STEP, ...undos.toReversed()]],
    ['by name', [...undos, UNWINDING_STEP]],
  ])(
    'with the clock stopped, listed %s, whichever delete fails once: no undo is left for a step to come',
    async (_how, undone) => {
      const all = ['charge', 'note', 'reserve', ...undone];
      for (const refused of all) {
        const steps = memoryStepStore();
        let down = true;
        const del: StepStore['del'] = (runId, name) => {
          if (!down || name !== refused) return steps.del(runId, name);
          down = false;
          return Promise.reject(new StoreAway());
        };
        const driver = memoryJobDriver({ steps: { ...steps, del } });
        const { id, runId } = await enqueue(driver, 'sync:1');
        await claimOne(driver);
        for (const [at, name] of ['fetch', ...all].entries()) {
          const output = name === UNWINDING_STEP ? { error: 'no stock' } : null;
          const startedAt = Math.min(at, 1);
          await steps.put({ runId, name, status: 'completed', startedAt, attempts: 1, output });
        }
        await driver.nack(id, { workerId: 'w1', claim: 1, delayMs: 0, deadLetter: true });
        const left = async () => (await steps.list(runId)).map((step) => step.name);
        const retry = async (fromStep: string) => driver.introspect?.requeue(id, { fromStep });
        await expect(retry('fetch')).rejects.toThrow('the store is away');
        // What is left is the run as it stood earlier: the forward steps up to one, and the mark while
        // any undo is on record.
        const forward = ['fetch', 'charge', 'note', 'reserve'];
        const standing = (await left()).filter((name) => forward.includes(name));
        expect(standing).toEqual(forward.slice(0, standing.length));
        expect(await left()).toContain(UNWINDING_STEP);
        // Gone before an undo was refused, `fetch` is no place to start at: the mark is.
        await retry(standing.length > 0 ? 'fetch' : UNWINDING_STEP);
        expect(await left()).toEqual([]);
        expect((await driver.introspect?.job(id))?.state).toBe('ready');
      }
    },
  );
});

describe('memory: a requeue over the store of its own is one turn', () => {
  test('an enqueue of its key at any instant finds it as it was or as it is, never in between', async () => {
    const seen = new Set<string>();
    for (let turns = 0; turns < 12; turns += 1) {
      const driver = memoryJobDriver();
      const { id, runId } = await enqueue(driver, 'sync:1');
      await claimOne(driver);
      for (const [at, name] of ['charge', 'reserve'].entries()) {
        await driver.steps.put({ runId, name, status: 'completed', startedAt: at, attempts: 1 });
      }
      await driver.nack(id, { workerId: 'w1', claim: 1, delayMs: 0, deadLetter: true });
      const retry = codeOf(
        driver.introspect?.requeue(id, { fromStep: 'charge' }) ?? Promise.resolve(),
      );
      for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
      const { deduped } = await enqueue(driver, 'sync:1');
      const code = await retry;
      const names = (await driver.steps.list(runId)).map((step) => step.name);
      // Refused, it dropped nothing: a plain retry later on must not charge again.
      expect({ code, deduped, names }).toEqual(
        deduped
          ? { code: undefined, deduped, names: [] }
          : { code: 'X_JOB_DUPLICATE', deduped, names: ['charge', 'reserve'] },
      );
      seen.add(String(code));
    }
    expect([...seen].toSorted()).toEqual(['X_JOB_DUPLICATE', 'undefined']);
  });
});

describe('memory: requeue takes a finished job and nothing else', () => {
  test('a RUNNING job is refused, and keeps its claim', async () => {
    const driver = memoryJobDriver();
    const { id } = await enqueue(driver, 'sync:1');
    await claimOne(driver);
    expect(await codeOf(driver.introspect?.requeue(id) ?? Promise.resolve())).toBe(
      'X_JOB_NOT_REQUEUEABLE',
    );
    const after = await driver.introspect?.job(id);
    expect(after?.state).toBe('running');
    expect(after?.claimedBy).toBe('w1');
  });

  test('a done job whose key a live job now holds is X_JOB_DUPLICATE, never a second live row', async () => {
    const driver = memoryJobDriver();
    const { id } = await enqueue(driver, 'sync:1');
    await claimOne(driver);
    await driver.ack(id, { workerId: 'w1', claim: 1 });
    await enqueue(driver, 'sync:1');
    expect(await codeOf(driver.introspect?.requeue(id) ?? Promise.resolve())).toBe(
      'X_JOB_DUPLICATE',
    );
    expect((await driver.introspect?.job(id))?.state).toBe('done');
  });

  test('a dead job comes back ready at attempt 0, unclaimed', async () => {
    const driver = memoryJobDriver();
    const { id } = await enqueue(driver, 'sync:1');
    await claimOne(driver);
    await driver.nack(id, { workerId: 'w1', claim: 1, delayMs: 0, deadLetter: true });
    const back = await driver.introspect?.requeue(id);
    expect(back?.state).toBe('ready');
    expect(back?.attempt).toBe(0);
    expect(back?.claimedBy).toBeUndefined();
  });
});

describe('memory: fromStep drops that step AND every step after it', () => {
  test('earlier steps stay memoized, the target and later ones are gone', async () => {
    const clock = frozenClock('2026-01-01T00:00:00.000Z');
    const driver = memoryJobDriver({ clock });
    const { id, runId } = await enqueue(driver, 'sync:1');
    await claimOne(driver);
    const steps = driver.steps;
    for (const [index, name] of ['fetch', 'charge', 'email'].entries()) {
      await steps.put({
        runId,
        name,
        status: 'completed',
        output: index,
        startedAt: index,
        attempts: 1,
      });
    }
    await driver.nack(id, { workerId: 'w1', claim: 1, delayMs: 0, deadLetter: true });
    await driver.introspect?.requeue(id, { fromStep: 'charge' });
    expect((await steps.list(runId)).map((record) => record.name)).toEqual(['fetch']);
  });

  // A step sharing the target's millisecond is not provably later, and re-running an EARLIER one —
  // the charge before the receipt — is the worse mistake, so a tie is kept.
  test('a step that started in the same millisecond as the target is kept', async () => {
    const driver = memoryJobDriver();
    const { id, runId } = await enqueue(driver, 'sync:2');
    await claimOne(driver);
    for (const name of ['charge', 'receipt']) {
      await driver.steps.put({
        runId,
        name,
        status: 'completed',
        output: 1,
        startedAt: 7,
        attempts: 1,
      });
    }
    await driver.nack(id, { workerId: 'w1', claim: 1, delayMs: 0, deadLetter: true });
    await driver.introspect?.requeue(id, { fromStep: 'receipt' });
    expect((await driver.steps.list(runId)).map((record) => record.name)).toEqual(['charge']);
  });
});

describe('pg: the same two refusals, before the statement', () => {
  function executorAnswering(state: string, holder: readonly { id: string }[] = []) {
    const sql: string[] = [];
    const executor: PgExecutor = {
      query<R>(text: string): Promise<readonly R[]> {
        sql.push(text);
        if (text.includes('where id = $1') && text.trim().startsWith('select')) {
          return Promise.resolve([
            {
              id: 'job-1',
              name: 'sync',
              queue: 'default',
              input: {},
              idempotency_key: 'sync:1',
              run_id: 'run-1',
              attempt: 1,
              max_attempts: 3,
              state,
              tenant_id: null,
              last_error: null,
              claimed_by: state === 'running' ? 'w1' : null,
              traceparent: null,
              enqueued_by: null,
              run_at: '0',
              visible_at: null,
              created_at: '0',
              updated_at: '0',
            },
          ] as unknown as readonly R[]);
        }
        if (text.includes('idempotency_key = $3'))
          return Promise.resolve(holder as unknown as readonly R[]);
        return Promise.resolve([] as readonly R[]);
      },
    };
    return { executor, sql };
  }

  const pg = (executor: PgExecutor) => postgresJobDriver({ executor });

  test('a running row is refused and no update is sent', async () => {
    const { executor, sql } = executorAnswering('running');
    expect(await codeOf(pg(executor).introspect?.requeue('job-1') ?? Promise.resolve())).toBe(
      'X_JOB_NOT_REQUEUEABLE',
    );
    expect(sql.some((text) => text.includes('update x_jobs'))).toBe(false);
    expect(sql.some((text) => text.includes('delete from x_job_steps'))).toBe(false);
  });

  test('a key a live row holds is X_JOB_DUPLICATE, not a raw 23505', async () => {
    const { executor } = executorAnswering('done', [{ id: 'job-2' }]);
    expect(await codeOf(pg(executor).introspect?.requeue('job-1') ?? Promise.resolve())).toBe(
      'X_JOB_DUPLICATE',
    );
  });

  test('the update is fenced to finished states and releases the claim', () => {
    expect(SQL_JOB_REQUEUE).toContain("state in ('dead', 'cancelled', 'done', 'failed')");
    expect(SQL_JOB_REQUEUE).toContain('claimed_by = null');
  });

  test('a refused requeue from a step deletes no step: the refusal comes before the statement', async () => {
    const { executor, sql } = executorAnswering('running');
    expect(
      await codeOf(
        pg(executor).introspect?.requeue('job-1', { fromStep: 'charge' }) ?? Promise.resolve(),
      ),
    ).toBe('X_JOB_NOT_REQUEUEABLE');
    expect(sql.some((text) => text.includes('delete from x_job_steps'))).toBe(false);
  });

  test('the steps are dropped by the statement that moves the row, off the row it moved', () => {
    // One statement: a delete sent first had already run when the update matched nothing.
    expect(SQL_JOB_REQUEUE).toContain('delete from x_job_steps s');
    expect(SQL_JOB_REQUEUE).toContain('from requeued r');
    expect(SQL_JOB_REQUEUE).toContain('s.run_id = r.run_id');
    expect(SQL_JOB_REQUEUE).toContain('t.name = $2::text');
  });
});
