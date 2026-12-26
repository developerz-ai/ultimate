// What every `JobDriver` must know about a run that already STARTED: `expiresAt` never buries it, and
// a debounce never feeds it a second input. `attempt` cannot answer either — a drain, a rate-limit
// deferral and a suspension all hand a row back uncounted, so it reads 0 with a step completed.
// Type-only imports from `@ultimat3/jobs`: the barrel never loads it.

import { expect } from 'bun:test';
import { uuidV7 } from '@ultimat3/core';
import type { ClaimedJob, JobDriver, JobRecord, NackOptions } from '@ultimat3/jobs';
import type { JobDriverCheck } from './job-driver-checks';
import { realClock } from './real-clock';

let minted = 0;

/** As `job-driver-checks-enqueue.ts`: instants the database's clock and a frozen one agree on. */
const LONG_AGO = 1;
const FAR_AHEAD = Date.UTC(9999, 0, 1);

/** How long the expiring rows stay good: room for sixteen round trips on a loaded machine. */
const GOOD_FOR_MS = 2_000;

/** A queue and a job name of this check's own, so checks sharing one store never see each other. */
const scope = (): { readonly queue: string; readonly name: string } => {
  minted += 1;
  const tag = `${process.pid.toString(36)}-r${minted.toString(36)}`;
  return { queue: `conformance-${tag}`, name: `conformance.job-${tag}` };
};

const WORKER = 'w-started';

const claimAll = (
  driver: JobDriver,
  queue: string,
  onExhausted: (rows: readonly JobRecord[]) => void = () => undefined,
): Promise<readonly ClaimedJob[]> =>
  driver.claim({
    queues: [queue],
    limit: 10,
    visibilityTimeoutMs: 30_000,
    workerId: WORKER,
    onExhausted,
  });

const nack = async (
  driver: JobDriver,
  row: ClaimedJob,
  options: Omit<NackOptions, 'workerId' | 'claim'>,
): Promise<void> => {
  expect(await driver.nack(row.id, { workerId: WORKER, claim: row.claim, ...options })).toBe(true);
};

/** Record step `name` of `row`'s run as completed, under the claim that ran it. */
const complete = (driver: JobDriver, row: ClaimedJob, name: string): Promise<void> =>
  driver.steps.put(
    {
      runId: row.runId,
      name,
      status: 'completed',
      output: { from: row.input },
      startedAt: LONG_AGO,
      completedAt: LONG_AGO,
      attempts: 1,
    },
    { job: row.name, jobId: row.id, workerId: WORKER, claim: row.claim },
  );

/** One row of `at`, claimed, with step `load` completed — the run a debounce then meets. */
async function loadedRun(
  driver: JobDriver,
  at: { readonly queue: string; readonly name: string },
): Promise<{ readonly first: ClaimedJob; readonly replace: ReplaceBase }> {
  const replace: ReplaceBase = {
    name: at.name,
    queue: at.queue,
    idempotencyKey: 'edited',
    maxAttempts: 5,
    onConflict: 'replace',
    runAt: LONG_AGO,
  };
  await driver.enqueue({ ...replace, input: { v: 1 } });
  const [first] = await claimAll(driver, at.queue);
  if (first === undefined) return expect.unreachable('the fresh row was claimable');
  await complete(driver, first, 'load');
  return { first, replace };
}

interface ReplaceBase {
  readonly name: string;
  readonly queue: string;
  readonly idempotencyKey: string;
  readonly maxAttempts: number;
  readonly onConflict: 'replace';
  readonly runAt: number;
}

export const STARTED_CHECKS: readonly JobDriverCheck[] = [
  {
    name: 'a step that was taken back or has ended is not begun again by a write that comes late',
    async run(driver) {
      for (const status of ['cleared', 'completed', 'failed'] as const) {
        const at = scope();
        const base = { name: at.name, queue: at.queue, idempotencyKey: 'once', maxAttempts: 3 };
        await driver.enqueue({ ...base, input: {} });
        const [row] = await claimAll(driver, at.queue);
        if (row === undefined) return expect.unreachable('the fresh row was claimable');
        const began = {
          runId: row.runId,
          name: 'charge',
          status: 'started',
          startedAt: LONG_AGO,
        } as const;
        const under = (held: ClaimedJob) =>
          ({ job: held.name, jobId: held.id, workerId: WORKER, claim: held.claim }) as const;
        const late = { ...began, attempts: 0 };
        await driver.steps.put(late, under(row));
        await driver.steps.put({ ...late, status, attempts: 1 }, under(row));
        // Sent first, and on its way until now: the claim still holds, and the step has moved on.
        const refusal = await driver.steps.put(late, under(row)).then(
          () => undefined,
          (error: { readonly code?: unknown }) => error.code,
        );
        expect(refusal).toBe('X_JOB_LEASE_LOST');
        expect(await driver.steps.get(row.runId, 'charge')).toMatchObject({ status, attempts: 1 });
        if (status !== 'cleared') continue;
        // The next attempt has read the record, and begins the step over it.
        await nack(driver, row, { delayMs: 0, countsAsAttempt: false });
        const [next] = await claimAll(driver, at.queue);
        if (next === undefined) return expect.unreachable('the row was handed back');
        await driver.steps.put({ ...began, attempts: 1 }, under(next));
        expect(await driver.steps.get(row.runId, 'charge')).toMatchObject({ status: 'started' });
      }
    },
  },
  {
    name: 'expiresAt buries only a run no body started, however the started one was handed back',
    async run(driver) {
      // Every store here reads its own clock, and none of them is the frozen one.
      using _real = realClock();
      const at = scope();
      const expiresAt = Date.now() + GOOD_FOR_MS;
      const keys = new Map<string, string>();
      const labels = (rows: readonly JobRecord[]): readonly string[] =>
        rows.map((row) => keys.get(row.id) ?? row.id).sort();
      const enqueue = async (key: string): Promise<void> => {
        const { id } = await driver.enqueue({
          name: at.name,
          queue: at.queue,
          input: {},
          idempotencyKey: key,
          maxAttempts: 3,
          expiresAt,
        });
        keys.set(id, key);
      };
      const uncounted = { delayMs: 0, countsAsAttempt: false } as const;
      // Over a cap: the claim is given back before any body, so its start-by time still stands.
      const shed = { ...uncounted, unstarted: true } as const;
      const handBack = new Map<string, Omit<NackOptions, 'workerId' | 'claim'>>([
        // A drain's cut-off, a rate-limit refusal inside a later step, a `step.sleep`.
        ['drained', uncounted],
        ['deferred', { ...uncounted, error: 'rate limited' }],
        ['slept', { ...uncounted, park: true }],
        ['shed', shed],
      ]);
      const first = ['deferred', 'drained', 'shed', 'slept'];
      for (const key of first) await enqueue(key);
      const held = await claimAll(driver, at.queue);
      expect(labels(held)).toEqual(first);
      for (const row of held) await nack(driver, row, handBack.get(keys.get(row.id) ?? '') ?? shed);
      // Every one is claimed again and shed: `ready`, attempt 0, and its LAST claim ran no body. Only
      // the row whose every claim was shed never started.
      const again = await claimAll(driver, at.queue);
      expect(labels(again)).toEqual(first);
      for (const row of again) await nack(driver, row, shed);
      await enqueue('waited');
      while (Date.now() <= expiresAt) await Bun.sleep(expiresAt - Date.now() + 1);

      const buried: JobRecord[] = [];
      const taken = await claimAll(driver, at.queue, (rows) => buried.push(...rows));
      expect(labels(taken)).toEqual(['deferred', 'drained', 'slept']);
      expect(labels(buried)).toEqual(['shed', 'waited']);
      expect(buried.map((row) => [row.state, row.lastError])).toEqual([
        ['failed', 'expired'],
        ['failed', 'expired'],
      ]);
    },
  },
  {
    name: "a replace onto a retry starts a new run: the old input's steps never replay",
    async run(driver) {
      for (const counted of [true, false]) {
        const at = scope();
        const { first, replace } = await loadedRun(driver, at);
        await nack(driver, first, {
          delayMs: 60_000,
          error: 'search is down',
          countsAsAttempt: counted,
        });
        const edit = uuidV7();
        const answer = await driver.enqueue({ ...replace, id: edit, input: { v: 2 } });
        // The same row, for whoever holds its id; the run is another one.
        expect({ id: answer.id, deduped: answer.deduped }).toEqual({ id: first.id, deduped: true });
        expect(answer.runId).not.toBe(first.runId);
        // The relay publishing the edit again starts no third run.
        expect(await driver.enqueue({ ...replace, id: edit, input: { v: 2 } })).toEqual(answer);

        const [second] = await claimAll(driver, at.queue);
        if (second === undefined) return expect.unreachable('the edited row was claimable');
        expect(second).toMatchObject({ id: first.id, input: { v: 2 }, attempt: 1, steps: [] });
        expect(second.runId).toBe(answer.runId);
        expect(second.claim).toBeGreaterThan(first.claim);
        expect(second.lastError).toBeUndefined();
        // What the first input did stays on record, under the run that did it.
        expect((await driver.steps.list(first.runId)).map((step) => step.name)).toEqual(['load']);
        // The body still unwinding from the first run can settle nothing of the second.
        expect(await driver.ack(first.id, { workerId: WORKER, claim: first.claim })).toBe(false);
      }
    },
  },
  {
    name: 'a replace onto a row no claim ever took keeps its run',
    async run(driver) {
      const at = scope();
      const base = { name: at.name, queue: at.queue, idempotencyKey: 'fresh', maxAttempts: 3 };
      const holder = await driver.enqueue({ ...base, input: { v: 1 }, runAt: FAR_AHEAD });
      const answer = await driver.enqueue({
        ...base,
        input: { v: 2 },
        onConflict: 'replace',
        runAt: LONG_AGO,
      });
      expect(answer).toEqual({ id: holder.id, runId: holder.runId, deduped: true });
      const [row] = await claimAll(driver, at.queue);
      expect(row).toMatchObject({ runId: holder.runId, input: { v: 2 }, attempt: 1 });
    },
  },
  {
    name: "a replace onto a retry brings its own expiresAt: the new run expires if it can't start",
    async run(driver) {
      const at = scope();
      const { first, replace } = await loadedRun(driver, at);
      await nack(driver, first, { delayMs: 60_000, error: 'search is down' });
      await driver.enqueue({ ...replace, input: { v: 2 }, expiresAt: LONG_AGO });
      const buried: JobRecord[] = [];
      expect(await claimAll(driver, at.queue, (rows) => buried.push(...rows))).toEqual([]);
      expect(buried.map((row) => [row.id, row.lastError])).toEqual([[first.id, 'expired']]);
    },
  },
  {
    name: 'a replace onto a run unwinding its compensations is refused the row, as onto a running one',
    async run(driver) {
      const at = scope();
      const { first, replace } = await loadedRun(driver, at);
      // What `compensates: true` writes before its first compensator (`UNWINDING_STEP`).
      await complete(driver, first, 'unwinding');
      await nack(driver, first, { delayMs: 0, error: 'the refund failed' });
      const answer = await driver.enqueue({ ...replace, input: { v: 2 } });
      expect(answer).toEqual({ id: first.id, runId: first.runId, deduped: true });
      const [again] = await claimAll(driver, at.queue);
      expect(again).toMatchObject({ runId: first.runId, input: { v: 1 }, attempt: 2 });
      expect(again?.steps?.map((step) => step.name).sort()).toEqual(['load', 'unwinding']);
    },
  },
  {
    name: 'a replace onto a row x jobs retry requeued starts a new run too',
    async run(driver) {
      const requeue = driver.introspect?.requeue;
      // A driver without the operator surface has no retry to check.
      if (requeue === undefined) return;
      const at = scope();
      const { first, replace } = await loadedRun(driver, at);
      await nack(driver, first, { delayMs: 0, error: 'gave up', deadLetter: true });
      // `attempt` is 0 again here, with the old input's step still on record.
      expect((await requeue(first.id)).attempt).toBe(0);
      await driver.enqueue({ ...replace, input: { v: 2 } });
      const [second] = await claimAll(driver, at.queue);
      expect(second).toMatchObject({ id: first.id, input: { v: 2 }, attempt: 1, steps: [] });
    },
  },
];
