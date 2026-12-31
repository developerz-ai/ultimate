// What every `JobDriver` must do with an enqueue that arrives after a CANCEL whose run is still
// undoing its steps.
//
// That run is on its way out and no longer stands for its key: work asked for
// since is a run of its own, recorded behind the undo and started in the write that ends it — never
// answered `deduped` onto a run that ends `cancelled`. Type-only imports from `@ultimat3/jobs`: the
// barrel never loads it.

import { expect } from 'bun:test';
import { uuidV7 } from '@ultimat3/core';
import type { ClaimedJob, EnqueueRequest, JobDriver, JobRecord } from '@ultimat3/jobs';
import type { JobDriverCheck } from './job-driver-checks';

let minted = 0;

/** As `job-driver-checks-enqueue.ts`: an instant the database's clock and a frozen one agree on. */
const LONG_AGO = 1;
const WORKER = 'w-cancel';
/** `StepRecord.event` of a step declared with a compensator: owed an undo once `completed`. */
const OWES_UNDO = 'compensate:owed';

type Sent = EnqueueRequest & { readonly id: string; readonly runId: string };

const POLICIES: readonly Partial<EnqueueRequest>[] = [
  {},
  { onConflict: 'error' },
  { onConflict: 'replace' },
  { onConflict: 'replace', compensates: true },
];

/** One compensating job on a queue of its own, charged once and back in the queue to be retried. */
export async function charged(driver: JobDriver, maxAttempts = 9) {
  minted += 1;
  const tag = `${process.pid.toString(36)}-x${minted.toString(36)}`;
  const at = { queue: `conformance-${tag}`, name: `conformance.job-${tag}`, tenantId: `t-${tag}` };
  /** As the outbox sends one: a single id, for the job and for its run (`EnqueueRequest.runId`). */
  const send = (v: number, extra: Partial<EnqueueRequest> = {}): Sent => {
    const id = uuidV7();
    return {
      ...at,
      idempotencyKey: 'order',
      maxAttempts,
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
    return row ?? expect.unreachable('a row of the key was claimable');
  };
  const put = (row: ClaimedJob, name: string, event?: string, output: unknown = name) =>
    driver.steps.put(
      {
        runId: row.runId,
        name,
        status: 'completed',
        output,
        ...(event === undefined ? {} : { event }),
        startedAt: LONG_AGO,
        completedAt: LONG_AGO,
        attempts: 1,
      },
      { job: row.name, jobId: row.id, ...by(row) },
    );
  // The operator's cancel where the driver has one, the tenant's where it does not: one rule.
  const cancel = async (id: string): Promise<string | undefined> =>
    driver.introspect?.cancel === undefined
      ? (await driver.tenantJobs?.cancel({ jobId: id, tenantId: at.tenantId }))?.state
      : (await driver.introspect.cancel(id))?.state;

  await driver.enqueue(send(1));
  const first = await one();
  await put(first, 'charge', OWES_UNDO);
  expect(await driver.nack(first.id, { ...by(first), delayMs: 0, error: 'no stock' })).toBe(true);
  /** The attempt that undoes the charge, and the cancel its worker then ends the row with. */
  const undone = async (row: ClaimedJob): Promise<void> => {
    await put(row, 'compensate:charge');
    expect(await cancel(row.id)).toBe('cancelled');
  };
  return { send, claim, one, put, cancel, undone, first, buried };
}

const by = (row: ClaimedJob) => ({ workerId: WORKER, claim: row.claim });

/** Neither surface that cancels: nothing here to hold the driver to. */
export const cannotCancel = (driver: JobDriver): boolean =>
  driver.introspect?.cancel === undefined && driver.tenantJobs === undefined;

/** `row` is `sent`, on its first attempt, under the ids it was answered with. */
const startedFresh = (row: ClaimedJob, sent: Sent, input: unknown = sent.input): void => {
  expect({ id: row.id, runId: row.runId, input: row.input, steps: row.steps }).toEqual({
    id: sent.id,
    runId: sent.runId,
    input,
    steps: [],
  });
  expect([row.attempt, row.claim]).toEqual([1, 1]);
};

const own = (sent: Sent) => ({ id: sent.id, runId: sent.runId, deduped: false });

export const CANCELLED_CHECKS: readonly JobDriverCheck[] = [
  {
    name: 'cancel: an enqueue sent while the cancelled run undoes itself runs after it, under its own ids',
    async run(driver) {
      if (cannotCancel(driver)) return;
      for (const policy of POLICIES) {
        for (const when of ['before the undo is claimed', 'while it runs'] as const) {
          const { send, claim, one, cancel, undone, first } = await charged(driver);
          const again = send(2, policy);
          expect(await cancel(first.id)).toBe('ready');
          if (when !== 'while it runs') expect(await driver.enqueue(again)).toEqual(own(again));
          const undo = await one();
          expect([undo.id, undo.runId, undo.input]).toEqual([first.id, first.runId, { v: 1 }]);
          if (when === 'while it runs') expect(await driver.enqueue(again)).toEqual(own(again));
          // Published twice, its first answer lost: the same run, and said to be.
          if (policy.onConflict !== 'replace') {
            expect(await driver.enqueue(again)).toEqual({ ...own(again), deduped: true });
          }
          // Never beside the undo, and never shown to it as a step of its run.
          expect(await claim()).toEqual([]);
          expect((await driver.steps.list(first.runId)).map((step) => step.name).sort()).toEqual([
            'charge',
            'unwinding',
          ]);
          await undone(undo);
          const next = await one();
          startedFresh(next, again);
          expect(await driver.ack(next.id, by(next))).toBe(true);
          // Once: the relay publishing it again changes nothing.
          expect((await driver.enqueue(again)).deduped).toBe(true);
          expect(await claim()).toEqual([]);
        }
      }
    },
  },
  {
    name: 'cancel: that enqueue runs though the undo never succeeds, a crash on its last attempt too',
    async run(driver) {
      if (cannotCancel(driver)) return;
      for (const ending of ['dead', 'failed', 'buried'] as const) {
        const { send, claim, one, cancel, first, buried } = await charged(driver, 2);
        await cancel(first.id);
        const undo = await one(ending === 'buried' ? 0 : undefined);
        const again = send(2);
        expect(await driver.enqueue(again)).toEqual(own(again));
        if (ending === 'buried') {
          const taken = await claim();
          expect(buried.map((row) => [row.id, row.state])).toEqual([[first.id, 'dead']]);
          startedFresh(taken[0] ?? (await one()), again);
          continue;
        }
        const end = ending === 'dead' ? { deadLetter: true } : { fail: true };
        expect(await driver.nack(undo.id, { ...by(undo), delayMs: 0, error: 'x', ...end })).toBe(
          true,
        );
        startedFresh(await one(), again);
      }
    },
  },
  {
    name: 'cancel: a second enqueue meets the one already waiting as it would a waiting row',
    async run(driver) {
      if (cannotCancel(driver)) return;
      const { send, claim, one, cancel, undone, first } = await charged(driver);
      await cancel(first.id);
      const older = send(0, { onConflict: 'replace', compensates: true });
      const waiting = send(2);
      const [plain, batched] = [send(3), send(4)];
      expect(await driver.enqueueMany([waiting, plain])).toEqual([
        own(waiting),
        { ...own(waiting), deduped: true },
      ]);
      expect(await driver.enqueueMany([batched])).toEqual([{ ...own(waiting), deduped: true }]);
      await expect(driver.enqueue(send(5, { onConflict: 'error' }))).rejects.toMatchObject({
        code: 'X_JOB_DUPLICATE',
      });
      // A debounce takes the waiting one's input and leaves it the ids its sender was given.
      const edit = send(6, { onConflict: 'replace', compensates: true });
      expect(await driver.enqueue(edit)).toEqual({ ...own(waiting), deduped: true });
      const undo = await one();
      await undone(undo);
      // Staged before what is waiting and published after it all: answered by the row that holds the
      // newer input, never by the cancelled one it was recorded on.
      expect(await driver.enqueue(older)).toEqual({ ...own(waiting), deduped: true });
      const next = await one();
      startedFresh(next, waiting, { v: 6 });
      expect(await driver.ack(next.id, by(next))).toBe(true);
      expect((await driver.enqueue(edit)).deduped).toBe(true);
      expect(await claim()).toEqual([]);
    },
  },
  {
    name: 'cancel: it stops the edit that waited on the run, and asked again nothing sent since',
    async run(driver) {
      if (cannotCancel(driver)) return;
      const edit = { onConflict: 'replace', compensates: true } as const;
      // An edit that waited on the retry when the cancel came: it is stopped with it.
      const before = await charged(driver);
      await driver.enqueue(before.send(2, edit));
      await before.cancel(before.first.id);
      await before.undone(await before.one());
      expect(await before.claim()).toEqual([]);

      // A cancel whose answer was lost is sent again: it names the old run, and what was accepted
      // under an id of its own in between is not that run's to lose.
      const again = await charged(driver);
      await driver.enqueue(again.send(2, edit));
      await again.cancel(again.first.id);
      const since = again.send(3);
      expect(await driver.enqueue(since)).toEqual(own(since));
      await again.cancel(again.first.id);
      const undo = await again.one();
      await again.cancel(again.first.id);
      await again.undone(undo);
      startedFresh(await again.one(), since);
      expect(await again.claim()).toEqual([]);
    },
  },
  {
    name: 'cancel: one that meets a FAILED run undoing itself lets it end so, and what follows runs',
    async run(driver) {
      if (cannotCancel(driver)) return;
      const { send, claim, one, put, cancel, first } = await charged(driver);
      const undo = await one();
      // The mark a run turned round by its own failure carries: nobody had cancelled it.
      await put(undo, 'unwinding', undefined, { error: 'no stock' });
      const meant = send(2);
      expect(await driver.enqueue(meant)).toEqual({
        id: first.id,
        runId: first.runId,
        deduped: true,
      });
      await cancel(first.id);
      const again = send(3);
      expect(await driver.enqueue(again)).toEqual(own(again));
      await put(undo, 'compensate:charge');
      expect(
        await driver.nack(undo.id, { ...by(undo), delayMs: 0, error: 'x', deadLetter: true }),
      ).toBe(true);
      startedFresh(await one(), again);
      expect(await claim()).toEqual([]);
    },
  },
  {
    name: 'cancel: a run that owes no undo ends at once, and its key is free',
    async run(driver) {
      if (cannotCancel(driver)) return;
      const { send, one, cancel, undone, first } = await charged(driver);
      const other = send(1, { idempotencyKey: 'another order' });
      await driver.enqueue(other);
      expect(await cancel(other.id)).toBe('cancelled');
      const same = send(2, { idempotencyKey: 'another order' });
      expect(await driver.enqueue(same)).toEqual(own(same));
      await cancel(same.id);
      await cancel(first.id);
      await undone(await one());
      const free = send(3);
      expect(await driver.enqueue(free)).toEqual(own(free));
      startedFresh(await one(), free);
    },
  },
];
