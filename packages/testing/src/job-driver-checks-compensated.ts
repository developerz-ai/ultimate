// What every `JobDriver` must do with a debounce that lands on a retry of a job declaring
// `compensates: true`.
//
// That run is owed an ending: finished, or undone. So it is left alone, and the
// edit is recorded on it and starts as the NEXT run in the very write that ends it — never lost, never
// started twice, never run beside the one before. Type-only imports from `@ultimat3/jobs`: the barrel
// never loads it.

import { expect } from 'bun:test';
import { uuidV7 } from '@ultimat3/core';
import type { ClaimedJob, EnqueueRequest, JobDriver, JobRecord } from '@ultimat3/jobs';
import type { JobDriverCheck } from './job-driver-checks';

let minted = 0;

/** As `job-driver-checks-enqueue.ts`: instants the database's clock and a frozen one agree on. */
const LONG_AGO = 1;
const FAR_AHEAD = Date.UTC(9999, 0, 1);
const WORKER = 'w-saga';

type Edit = EnqueueRequest & { readonly id: string; readonly runId: string };

/** A queue of this check's own, and requests for one key of one compensating job on it. */
function saga(driver: JobDriver) {
  minted += 1;
  // Keep saga queues and job names disjoint from claim checks even when their counters align.
  const tag = `saga-${process.pid.toString(36)}-${minted.toString(36)}`;
  const at = { queue: `conformance-${tag}`, name: `conformance.job-${tag}` };
  /** As the outbox sends one: a single id, for the job and for its run (`EnqueueRequest.runId`). */
  const edit = (v: number, extra: Partial<EnqueueRequest> = {}): Edit => {
    const id = uuidV7();
    return {
      ...at,
      idempotencyKey: 'order',
      maxAttempts: 3,
      onConflict: 'replace',
      compensates: true,
      runAt: LONG_AGO,
      input: { v },
      ...extra,
      id,
      runId: id,
    };
  };
  const buried: JobRecord[] = [];
  const claim = (visibilityTimeoutMs = 30_000): Promise<readonly ClaimedJob[]> =>
    driver.claim({
      queues: [at.queue],
      limit: 10,
      visibilityTimeoutMs,
      workerId: WORKER,
      onExhausted: (rows) => buried.push(...rows),
    });
  const one = async (visibilityTimeoutMs?: number): Promise<ClaimedJob> => {
    const [row, ...rest] = await claim(visibilityTimeoutMs);
    expect(rest).toEqual([]);
    return row ?? expect.unreachable('a row of the saga was claimable');
  };
  /** v1, claimed once: its card charged, its next step failed, back in the queue to be retried. */
  const charged = async (step = 'charge', maxAttempts = 3): Promise<ClaimedJob> => {
    await driver.enqueue(edit(1, { maxAttempts }));
    const first = await one();
    const record = { runId: first.runId, name: step, status: 'completed' as const };
    await driver.steps.put(
      { ...record, output: { v: 1 }, startedAt: LONG_AGO, completedAt: LONG_AGO, attempts: 1 },
      { job: first.name, jobId: first.id, workerId: WORKER, claim: first.claim },
    );
    expect(await driver.nack(first.id, { ...by(first), delayMs: 0, error: 'no stock' })).toBe(true);
    return first;
  };
  return { edit, claim, one, charged, buried };
}

const by = (row: ClaimedJob) => ({ workerId: WORKER, claim: row.claim });

/** The old run as its retry must find it: its own input, its own steps, and nothing about an edit. */
const untouched = (row: ClaimedJob, first: ClaimedJob, step = 'charge'): void => {
  expect({ id: row.id, runId: row.runId, input: row.input }).toEqual({
    id: first.id,
    runId: first.runId,
    input: { v: 1 },
  });
  expect(row.steps?.map((each) => each.name)).toEqual([step]);
};

/** `row` is `edit`, running for the first time under the ids the edit was sent with. */
const startedFresh = (row: ClaimedJob, edit: Edit): void => {
  expect(row).toMatchObject({ id: edit.id, runId: edit.runId, input: edit.input });
  expect({ attempt: row.attempt, claim: row.claim, steps: row.steps }).toEqual({
    attempt: 1,
    claim: 1,
    steps: [],
  });
};

export const COMPENSATED_CHECKS: readonly JobDriverCheck[] = [
  {
    name: 'compensates: a replace onto a retry waits for that run, and starts when it completes',
    async run(driver) {
      const { edit, claim, one, charged } = saga(driver);
      const first = await charged();
      const v2 = edit(2);
      // The holder's ids, as every debounce answers; the relay's repeat changes nothing.
      const answer = { id: first.id, runId: first.runId, deduped: true };
      expect(await driver.enqueue(v2)).toEqual(answer);
      expect(await driver.enqueue(v2)).toEqual(answer);

      const retry = await one();
      untouched(retry, first);
      expect(retry.attempt).toBe(2);
      expect((await driver.steps.list(first.runId)).map((step) => step.name)).toEqual(['charge']);
      // A hand-back is not an ending, and neither is a settle by a claim the row no longer carries.
      expect(await driver.ack(first.id, by(first))).toBe(false);
      await driver.nack(retry.id, { ...by(retry), delayMs: 0, countsAsAttempt: false });
      const last = await one();
      untouched(last, first);

      expect(await driver.ack(last.id, by(last))).toBe(true);
      const next = await one();
      startedFresh(next, v2);
      expect(await driver.ack(next.id, by(next))).toBe(true);
      // Once: not by the settle again, nor by the relay publishing the edit after it all.
      expect(await driver.ack(last.id, by(last))).toBe(false);
      expect((await driver.enqueue(v2)).deduped).toBe(true);
      expect(await claim()).toEqual([]);
    },
  },
  {
    name: 'compensates: the edit starts however the run before it ended, a crash on its last attempt too',
    async run(driver) {
      for (const ending of ['dead', 'failed', 'buried'] as const) {
        const { edit, claim, one, charged, buried } = saga(driver);
        const first = await charged('charge', 2);
        const v2 = edit(2);
        await driver.enqueue(v2);
        const retry = await one(ending === 'buried' ? 0 : undefined);
        untouched(retry, first);
        if (ending === 'buried') {
          // Its worker is gone and its lease lapsed on the final attempt: the CLAIM settles the row.
          const taken = await claim();
          expect(buried.map((row) => [row.id, row.state])).toEqual([[first.id, 'dead']]);
          startedFresh(taken[0] ?? (await one()), v2);
          continue;
        }
        const end = ending === 'dead' ? { deadLetter: true } : { fail: true };
        expect(await driver.nack(retry.id, { ...by(retry), delayMs: 0, error: 'x', ...end })).toBe(
          true,
        );
        startedFresh(await one(), v2);
      }
    },
  },
  {
    name: 'compensates: of several edits the newest is the one next run, sent while the run runs too',
    async run(driver) {
      const { edit, claim, one, charged } = saga(driver);
      const first = await charged();
      const [v2, v3, v4] = [edit(2), edit(3), edit(4)];
      await driver.enqueue(v3);
      // Staged before `v3` and published after it: older input never wins.
      await driver.enqueue(v2);
      const retry = await one();
      untouched(retry, first);
      expect(await driver.enqueue(v4)).toMatchObject({ id: first.id, deduped: true });
      await driver.enqueue(v3);
      expect(await driver.ack(retry.id, by(retry))).toBe(true);
      const next = await one();
      startedFresh(next, v4);
      expect(await driver.ack(next.id, by(next))).toBe(true);
      for (const stale of [v2, v3, v4]) {
        expect((await driver.enqueue(stale)).deduped).toBe(true);
      }
      expect(await claim()).toEqual([]);
    },
  },
  {
    name: 'compensates: an edit waits out a run already undoing its steps, and runs after it',
    async run(driver) {
      const { edit, one, charged } = saga(driver);
      const first = await charged('unwinding');
      const v2 = edit(2);
      await driver.enqueue(v2);
      const retry = await one();
      untouched(retry, first, 'unwinding');
      expect(
        await driver.nack(retry.id, { ...by(retry), delayMs: 0, error: 'x', deadLetter: true }),
      ).toBe(true);
      startedFresh(await one(), v2);
    },
  },
  {
    name: 'compensates: the next run keeps the edit its own runAt and expiresAt',
    async run(driver) {
      for (const when of [{ runAt: FAR_AHEAD }, { expiresAt: LONG_AGO }]) {
        const { edit, claim, one, charged, buried } = saga(driver);
        await charged();
        const v2 = edit(2, when);
        await driver.enqueue(v2);
        const retry = await one();
        expect(await driver.ack(retry.id, by(retry))).toBe(true);
        expect(await claim()).toEqual([]);
        expect(buried.map((row) => [row.id, row.lastError])).toEqual(
          'expiresAt' in when ? [[v2.id, 'expired']] : [],
        );
      }
    },
  },
  {
    name: 'compensates: a run nobody claimed has nothing to undo, and takes the edit itself',
    async run(driver) {
      const { edit, claim, one } = saga(driver);
      const holder = await driver.enqueue(edit(1, { runAt: FAR_AHEAD }));
      expect(await driver.enqueue(edit(2))).toEqual({ ...holder, deduped: true });
      const row = await one();
      expect(row).toMatchObject({ id: holder.id, runId: holder.runId, input: { v: 2 } });
      expect(await driver.ack(row.id, by(row))).toBe(true);
      expect(await claim()).toEqual([]);
    },
  },
  {
    name: 'compensates: a cancel stops the run and the edit waiting on it; x jobs retry brings both back',
    async run(driver) {
      const operator = driver.introspect;
      // A driver without the operator surface has no cancel to check.
      if (operator?.cancel === undefined || operator.requeue === undefined) return;
      const { edit, claim, one, charged } = saga(driver);
      const first = await charged();
      const v2 = edit(2);
      await driver.enqueue(v2);
      await operator.cancel(first.id);
      expect(await claim()).toEqual([]);
      // `--from-step` drops the steps after it, never the edit.
      await operator.requeue(first.id, { fromStep: 'charge' });
      const retry = await one();
      expect(retry).toMatchObject({ id: first.id, input: { v: 1 }, steps: [] });
      expect(await driver.ack(retry.id, by(retry))).toBe(true);
      startedFresh(await one(), v2);
    },
  },
];
