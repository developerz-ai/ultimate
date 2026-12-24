// A deploy that rolls: pods of this build beside workers of 33.1.4 on one store, forward or back. What
// this build records behind a run (`NEXT_RUN_STEP`) an old worker does not know, and it ends the run.
// The promise: whoever ended it, what an enqueue accepted runs, once — a worker of this build sees to
// it (`JobDriver.startStranded`). Postgres: `roll.job.test.ts`. Redis: `roll.live.test.ts`.

import { expect, test } from 'bun:test';
import { uuidV7 } from '@ultimat3/core';
import type { ClaimedJob, EnqueueRequest, JobDriver } from './driver';
import { claimOf } from './driver';
import { OWES_UNDO } from './steps-owed';

/** A worker of the old release: it sends that release's statements, and nothing of this one's. */
export interface OldWorker {
  claim(visibilityTimeoutMs?: number): Promise<{ readonly id: string; readonly claim: number }[]>;
  ack(id: string, claim: number): Promise<boolean>;
  dead(id: string, claim: number): Promise<boolean>;
}

export interface RollHarness {
  open(): Promise<{ readonly driver: JobDriver; readonly old: OldWorker }>;
}

const JOB = 'checkout';
const ORG = 'org-1';
const LONG_AGO = 1;

export function rollScenarios(label: string, harness: RollHarness): void {
  const open = async () => {
    const { driver, old } = await harness.open();
    /** As the outbox sends one: a single id, for the job and for its run (`EnqueueRequest.runId`). */
    const send = (v: number, extra: Partial<EnqueueRequest> = {}) => {
      const id = uuidV7();
      return {
        name: JOB,
        queue: 'default',
        input: { v },
        idempotencyKey: 'order',
        tenantId: ORG,
        maxAttempts: 3,
        runAt: LONG_AGO,
        ...extra,
        id,
        runId: id,
      };
    };
    const edit = (v: number) => send(v, { onConflict: 'replace', compensates: true });
    const claim = async (): Promise<readonly ClaimedJob[]> =>
      driver.claim({
        queues: ['default'],
        limit: 10,
        visibilityTimeoutMs: 30_000,
        workerId: 'new',
      });
    const one = async (): Promise<ClaimedJob> => {
      const [row, ...rest] = await claim();
      expect(rest).toEqual([]);
      return row ?? expect.unreachable('a row was claimable');
    };
    const put = (row: ClaimedJob, name: string, event?: string) =>
      driver.steps.put(
        {
          runId: row.runId,
          name,
          status: 'completed',
          output: 1,
          ...(event === undefined ? {} : { event }),
          startedAt: LONG_AGO,
          completedAt: LONG_AGO,
          attempts: 1,
        },
        { job: JOB, jobId: row.id, ...claimOf(row) },
      );
    const cancel = async (id: string) =>
      (await driver.tenantJobs?.cancel({ jobId: id, tenantId: ORG }))?.state;
    const state = async (id: string) =>
      (await driver.tenantJobs?.status({ jobId: id, tenantId: ORG }))?.state;
    /** What a worker of this build does on its own time: every run left behind, started. */
    const recover = async (): Promise<number> => (await driver.startStranded?.([JOB], 50)) ?? 0;
    const taken = async () => {
      const [row] = await old.claim();
      return row ?? expect.unreachable('the old worker found the row');
    };
    // Charged once by a new worker, failed, and waiting to be tried again.
    await driver.enqueue(send(1));
    const first = await one();
    await put(first, 'charge', OWES_UNDO);
    expect(await driver.nack(first.id, { ...claimOf(first), delayMs: 0, error: 'down' })).toBe(
      true,
    );
    return { driver, old, send, edit, claim, one, put, cancel, state, recover, taken, first };
  };

  /** `row` is what `sent` asked for, on its first attempt, under the ids its sender was given. */
  const isRunOf = (row: ClaimedJob, sent: EnqueueRequest): void => {
    expect([row.id, row.runId, row.input, row.attempt, row.steps]).toEqual([
      sent.id ?? '',
      sent.runId ?? '',
      sent.input,
      1,
      [],
    ]);
  };

  for (const ending of ['done', 'dead', 'buried'] as const) {
    test(`${label}: an edit waits on a run an old worker ends ${ending}: it runs, once`, async () => {
      const { driver, old, edit, claim, one, recover, taken } = await open();
      const v2 = edit(2);
      expect((await driver.enqueue(v2)).deduped).toBe(true);
      expect(await recover()).toBe(0);
      if (ending === 'buried') {
        // Two more leases that lapse: the last attempt's burial is the old claim's own.
        for (let lapse = 0; lapse < 3; lapse += 1) await old.claim(0);
      } else {
        const row = await taken();
        expect(await old[ending === 'done' ? 'ack' : 'dead'](row.id, row.claim)).toBe(true);
      }
      expect(await claim()).toEqual([]);
      // Two workers of this build at once, as at the end of a roll.
      const found = await Promise.all([recover(), recover()]);
      expect(found[0] + found[1]).toBe(1);
      const row = await one();
      isRunOf(row, v2);
      expect(await driver.ack(row.id, claimOf(row))).toBe(true);
      expect(await recover()).toBe(0);
      expect(await claim()).toEqual([]);
    });
  }

  test(`${label}: an enqueue after a cancel, the undo made by an old worker: it runs, and the cancelled run reads so`, async () => {
    const { driver, old, send, one, put, cancel, state, recover, first } = await open();
    expect(await cancel(first.id)).toBe('ready');
    const again = send(2);
    expect(await driver.enqueue(again)).toEqual({
      id: again.id,
      runId: again.runId,
      deduped: false,
    });
    const undo = await one();
    await put(undo, 'compensate:charge');
    // The old release has no other end for a run that undid itself.
    expect(await old.dead(undo.id, undo.claim)).toBe(true);
    expect(await state(first.id)).toBe('dead');
    expect(await recover()).toBe(1);
    expect(await state(first.id)).toBe('cancelled');
    isRunOf(await one(), again);
  });

  test(`${label}: a cancelled run an old worker gave up undoing stays dead: money is still owed`, async () => {
    const { driver, old, send, one, cancel, state, recover, first } = await open();
    await cancel(first.id);
    const again = send(2);
    await driver.enqueue(again);
    const undo = await one();
    expect(await old.dead(undo.id, undo.claim)).toBe(true);
    expect(await recover()).toBe(1);
    expect(await state(first.id)).toBe('dead');
    isRunOf(await one(), again);
  });

  test(`${label}: newer input took the key first: the old edit is dropped, never run over it`, async () => {
    const { driver, old, edit, claim, one, recover, taken } = await open();
    await driver.enqueue(edit(2));
    const row = await taken();
    await old.ack(row.id, row.claim);
    const v3 = edit(3);
    expect((await driver.enqueue(v3)).deduped).toBe(false);
    const run = await one();
    isRunOf(run, v3);
    await recover();
    await driver.ack(run.id, claimOf(run));
    await recover();
    expect(await claim()).toEqual([]);
  });

  test(`${label}: another run holds the key: an accepted enqueue waits its turn, and runs`, async () => {
    const { driver, old, send, one, put, cancel, recover, first } = await open();
    await cancel(first.id);
    const again = send(2);
    await driver.enqueue(again);
    const undo = await one();
    await put(undo, 'compensate:charge');
    await old.dead(undo.id, undo.claim);
    const later = send(3);
    expect((await driver.enqueue(later)).deduped).toBe(false);
    const run = await one();
    expect(await recover()).toBe(0);
    await driver.ack(run.id, claimOf(run));
    expect(await recover()).toBe(1);
    isRunOf(await one(), again);
  });

  test(`${label}: published again before anyone recovered it: still one run`, async () => {
    const { driver, old, send, claim, one, put, cancel, recover, first } = await open();
    await cancel(first.id);
    const again = send(2);
    await driver.enqueue(again);
    const undo = await one();
    await put(undo, 'compensate:charge');
    await old.dead(undo.id, undo.claim);
    await driver.enqueue(again);
    const run = await one();
    isRunOf(run, again);
    await driver.ack(run.id, claimOf(run));
    await recover();
    expect(await claim()).toEqual([]);
  });

  test(`${label}: ended by this build, nothing is left for anyone to recover`, async () => {
    const { driver, edit, one, recover } = await open();
    await driver.enqueue(edit(2));
    const row = await one();
    expect(await recover()).toBe(0);
    await driver.ack(row.id, claimOf(row));
    expect(await recover()).toBe(0);
    expect((await one()).input).toEqual({ v: 2 });
  });
}
