// A cancel against a run that is completing a step as it lands, over the embedded Postgres. The
// table (`saga-endings-fixture.ts`) proves a cancelled run is undone; this proves the instant
// between: a charge is either recorded and undone, or its record is refused — never cancelled over.
// Opt-in (`.job.`).

import { beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import type { ClaimedJob, JobDriver } from './driver';
import { claimOf } from './driver';
import { postgresJobDriver } from './driver-pg';
import { type EmbeddedPg, embeddedPg } from './embedded-pg-fixture';
import {
  pgTenantJobs,
  SQL_JOB_CANCEL_FOR,
  SQL_JOB_CANCEL_HOLD_FOR,
  SQL_JOB_CANCEL_UNDO_FOR,
} from './job-status-pg';
import { OWES_UNDO, OWES_UNDO_ONCE } from './steps-owed';
import type { StepRecord } from './steps-store';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

const ORG = '0190a0a0-0000-7000-8000-0000000000a1';

describe('a cancel and the step it lands on, on Postgres', () => {
  let pg: EmbeddedPg;
  let driver: JobDriver;
  let claimed: ClaimedJob;
  beforeEach(async () => {
    pg = await embeddedPg();
    await pg.reset();
    driver = postgresJobDriver({ executor: pg.executor });
    await driver.enqueue({
      name: 'checkout',
      queue: 'default',
      input: {},
      idempotencyKey: 'k',
      tenantId: ORG,
      maxAttempts: 3,
    });
    const [first] = await driver.claim({
      queues: ['default'],
      limit: 1,
      visibilityTimeoutMs: 30_000,
      workerId: 'w',
    });
    claimed = first ?? expect.unreachable('the fresh row was claimable');
  });

  const put = (step: Pick<StepRecord, 'name' | 'status'> & { event?: string }) =>
    driver.steps.put(
      { runId: claimed.runId, startedAt: 1, completedAt: 1, attempts: 1, ...step },
      { job: claimed.name, jobId: claimed.id, ...claimOf(claimed) },
    );
  const charge = () => put({ name: 'charge', status: 'completed', event: OWES_UNDO });
  const query = () => ({ jobId: claimed.id, tenantId: ORG });
  const names = async () => (await driver.steps.list(claimed.runId)).map((step) => step.name);

  /** The tenant's cancel, with `at` run just before the statement `before` is sent. */
  const cancel = (before?: string, at?: () => Promise<unknown>) => {
    const executor: PgExecutor = {
      query: async (text, values) => {
        if (text === before) await at?.();
        return pg.executor.query(text, values);
      },
    };
    return pgTenantJobs(() => executor).cancel(query(), 'changed my mind');
  };

  test('a charge recorded before the row is held is seen, and undone', async () => {
    expect((await cancel(SQL_JOB_CANCEL_HOLD_FOR, charge))?.state).toBe('ready');
    expect((await names()).sort()).toEqual(['charge', 'unwinding']);
  });

  test('one that comes after is refused: the row was taken from its worker first', async () => {
    let refused: unknown;
    const late = () => charge().catch((error: unknown) => (refused = error));
    expect((await cancel(SQL_JOB_CANCEL_FOR, late))?.state).toBe('cancelled');
    expect(refused).toMatchObject({ code: 'X_JOB_LEASE_LOST' });
    expect(await names()).toEqual([]);
  });

  test('a turned row is not due before the lease it ran under would have lapsed', async () => {
    await charge();
    const turned = await cancel();
    expect(turned?.runAt).toBe(claimed.visibleAt);
    // Waiting already, it is due at once.
    await pg.executor.query("update x_jobs set state = 'suspended' where id = $1", [claimed.id]);
    await pg.executor.query("delete from x_job_steps where name = 'unwinding'", []);
    expect((await cancel())?.runAt).toBeLessThan(claimed.visibleAt);
  });

  test('a run already undoing itself is left to finish, whoever holds it', async () => {
    await charge();
    await put({ name: 'unwinding', status: 'completed' });
    expect((await cancel())?.state).toBe('running');
    expect(
      await driver.heartbeat(claimed.id, { visibilityTimeoutMs: 1, ...claimOf(claimed) }),
    ).toBe(true);
  });

  test('its last undo recorded, the same call ends it', async () => {
    await charge();
    await put({ name: 'unwinding', status: 'completed' });
    await put({ name: 'compensate:charge', status: 'completed' });
    expect((await cancel())?.state).toBe('cancelled');
  });

  test('what owes an undo, and what does not', async () => {
    const owed = async (step: Parameters<typeof put>[0]) => {
      await pg.executor.query('delete from x_job_steps', []);
      await pg.executor.query(
        "update x_jobs set state = 'running', claimed_by = 'w', visible_at = now() where id = $1",
        [claimed.id],
      );
      await put(step);
      return (await cancel())?.state === 'ready';
    };
    expect(await owed({ name: 'note', status: 'completed' })).toBe(false);
    expect(await owed({ name: 'charge', status: 'failed', event: OWES_UNDO })).toBe(false);
    expect(await owed({ name: 'payout', status: 'started', event: OWES_UNDO_ONCE })).toBe(true);
    expect(await owed({ name: 'payout', status: 'cleared', event: OWES_UNDO_ONCE })).toBe(false);
  });

  test('a waiting row claimed between two of its statements is cancelled all the same', async () => {
    await driver.nack(claimed.id, { ...claimOf(claimed), delayMs: 0, error: 'no stock' });
    let taken = 0;
    const worker = async () => {
      const ask = { queues: ['default'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w2' };
      taken += (await driver.claim(ask)).length;
    };
    // Held by nobody when the first statement looked, running when the second did.
    expect((await cancel(SQL_JOB_CANCEL_FOR, worker))?.state).toBe('cancelled');
    expect(taken).toBe(1);
  });

  /** Every statement after the first is refused: an exhausted pool, a timeout, a pod killed there. */
  const cut = () => {
    let sent = 0;
    const executor: PgExecutor = {
      query: (text, values) => {
        sent += 1;
        return sent === 1
          ? pg.executor.query(text, values)
          : Promise.reject(new TypeError('connection reset'));
      },
    };
    return pgTenantJobs(() => executor).cancel(query(), 'changed my mind');
  };
  const ask = { queues: ['default'], limit: 1, visibilityTimeoutMs: 30_000, workerId: 'w2' };

  test('cut after its first statement, it never runs a job more often than it declares', async () => {
    await pg.executor.query('update x_jobs set max_attempts = 1', []);
    await expect(cut()).rejects.toThrow('connection reset');
    // The body has been stopped, and nobody may start it again before its lease would have lapsed.
    expect(
      await driver.heartbeat(claimed.id, { ...claimOf(claimed), visibilityTimeoutMs: 1 }),
    ).toBe(false);
    expect(await driver.claim(ask)).toEqual([]);
    await pg.age(60_000);
    // A lapsed final attempt, as of a worker that died: buried, and not attempt 2 of 1.
    expect(await driver.claim(ask)).toEqual([]);
    expect((await driver.introspect?.job(claimed.id))?.state).toBe('dead');
  });

  test('sent again after such a cut, it ends the run, or turns it round', async () => {
    await expect(cut()).rejects.toThrow('connection reset');
    expect((await cancel())?.state).toBe('cancelled');
  });

  test('a run that owes an undo, cut there, is turned round by the next cancel', async () => {
    await charge();
    await expect(cut()).rejects.toThrow('connection reset');
    const turned = await cancel();
    expect([turned?.state, turned?.runAt]).toEqual(['ready', claimed.visibleAt]);
    expect((await names()).sort()).toEqual(['charge', 'unwinding']);
  });

  test('the three statements are one cancel: the undo is sent only for a run that owes one', async () => {
    let undos = 0;
    await cancel(SQL_JOB_CANCEL_UNDO_FOR, async () => {
      undos += 1;
    });
    expect(undos).toBe(0);
  });
});
