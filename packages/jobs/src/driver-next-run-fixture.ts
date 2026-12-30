// A checkout edited while its retry waits, run by the real worker body on every driver: memory
// (`driver-parity-next-run.test.ts`), Postgres (`driver-pg-next-run.job.test.ts`) and Redis
// (`driver-redis-next-run.live.test.ts`). The old order is charged and shipped, or charged and
// refunded; then the edit runs, whole and once — a worker that dies on the way included.

import { afterEach, expect, test } from 'bun:test';
import { ctxOf, uuidV7 } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { ClaimedJob, EnqueueRequest, JobDriver } from './driver';
import { claimOf } from './driver';
import { executeJob } from './execute';
import type { JobHandle } from './job';
import { job, resetJobs } from './job';
import { outboxJobsFacade, resetJobsFacade, setJobsFacade } from './outbox';
import { OWES_UNDO } from './steps-owed';

export interface NextRunHarness {
  /** A store with no rows a scenario could mistake for its own. */
  driver(): Promise<JobDriver>;
  /** Time passing as the store sees it. */
  elapse(driver: JobDriver, ms: number): Promise<void>;
}

interface Order {
  readonly id: string;
  readonly item: string;
}

const LEASE_MS = 30_000;

/** What goes wrong in the world outside the job: input to the worker, never a test's verdict. */
class Mishap extends Error {
  constructor(what: 'worker killed' | 'carrier down') {
    super(what);
    this.name = 'Mishap';
  }
}

export function nextRunScenarios(label: string, harness: NextRunHarness): void {
  afterEach(() => {
    resetJobs();
    resetJobsFacade();
  });

  /** The checkout, its effects in order, and what each `ship` of an item does. */
  async function shop(shipping: Record<string, readonly ('ok' | 'down')[]>, attempts: number) {
    const driver = await harness.driver();
    const effects: string[] = [];
    const tries = new Map<string, number>();
    let dieIn: string | undefined;
    const effect = (name: string): string => {
      // The process is gone: nothing after this instant happens, and nobody settles the row.
      if (dieIn === name) throw new Mishap('worker killed');
      effects.push(name);
      return name;
    };
    const checkout: JobHandle<Order> = job<Order>({
      name: 'checkout',
      tenant: 'none',
      input: t.object({ id: t.string, item: t.string }),
      idempotencyKey: ({ id }) => `checkout:${id}`,
      retry: { attempts, backoff: 'fixed', jitter: 'none' },
      compensates: true,
      run: async ({ input, step }) => {
        await step.run('charge', () => effect(`charge ${input.item}`), {
          compensate: () => {
            effect(`refund ${input.item}`);
          },
        });
        await step.run('ship', () => {
          const at = tries.get(input.item) ?? 0;
          tries.set(input.item, at + 1);
          if (shipping[input.item]?.[at] === 'down') throw new Mishap('carrier down');
          return effect(`ship ${input.item}`);
        });
      },
    });
    setJobsFacade(outboxJobsFacade({ store: UNUSED, driver }, () => undefined));

    const claim = async (): Promise<ClaimedJob | undefined> =>
      (
        await driver.claim({
          queues: ['default'],
          limit: 1,
          visibilityTimeoutMs: LEASE_MS,
          workerId: 'w',
        })
      )[0];
    return {
      effects,
      edit: (item: string) => checkout.enqueue({ id: 'o-1', item }, { onConflict: 'replace' }),
      /** One attempt; `false` when nothing is due. With `dying`, the process ends in that effect. */
      async attempt(dying?: string): Promise<boolean> {
        const claimed = await claim();
        if (claimed === undefined) return false;
        dieIn = dying;
        // A dead process settles nothing: what its body would have said never reaches the queue.
        const gone: JobDriver = { ...driver, nack: () => Promise.resolve(false) };
        await executeJob({
          driver: dying === undefined ? driver : gone,
          claimed,
          handle: checkout,
          ctx: ctxOf({ role: 'worker' }),
        });
        dieIn = undefined;
        await harness.elapse(driver, dying === undefined ? 5_000 : LEASE_MS + 5_000);
        return true;
      },
    };
  }

  test(`${label}: a retry that succeeds ships its own order, then the edit runs`, async () => {
    const { effects, edit, attempt } = await shop({ red: ['down', 'ok'], blue: ['ok'] }, 3);
    await edit('red');
    await attempt();
    await edit('green');
    await edit('blue');
    while (await attempt());
    expect(effects).toEqual(['charge red', 'ship red', 'charge blue', 'ship blue']);
  });

  test(`${label}: a retry that fails for good is refunded, then the edit runs`, async () => {
    const { effects, edit, attempt } = await shop({ red: ['down', 'down'], blue: ['ok'] }, 2);
    await edit('red');
    await attempt();
    await edit('blue');
    while (await attempt());
    expect(effects).toEqual(['charge red', 'refund red', 'charge blue', 'ship blue']);
  });

  test(`${label}: a worker killed in the refund loses neither the refund nor the edit`, async () => {
    const { effects, edit, attempt } = await shop({ red: ['down', 'down'], blue: ['ok'] }, 2);
    await edit('red');
    await attempt();
    await edit('blue');
    expect(await attempt('refund red')).toBe(true);
    expect(effects).toEqual(['charge red']);
    while (await attempt());
    expect(effects).toEqual(['charge red', 'refund red', 'charge blue', 'ship blue']);
  });

  /** The queue alone, no body: what each call answers is the scenario. */
  async function queue() {
    const driver = await harness.driver();
    const claim = async (): Promise<ClaimedJob | undefined> =>
      (
        await driver.claim({
          queues: ['default'],
          limit: 1,
          visibilityTimeoutMs: LEASE_MS,
          workerId: 'w',
        })
      )[0];
    const send = (id: string, item: string, how: Partial<EnqueueRequest> = {}) =>
      driver.enqueue({
        id,
        name: 'checkout',
        queue: 'default',
        input: { item },
        idempotencyKey: 'o-1',
        tenantId: 't-1',
        maxAttempts: 9,
        compensates: true,
        ...how,
      });
    return {
      driver,
      send,
      claim,
      claimed: async () => (await claim()) ?? expect.unreachable('a row was claimable'),
      cancel: (jobId: string) => driver.tenantJobs?.cancel({ jobId, tenantId: 't-1' }),
      /** One completed step of the run `row` holds. */
      done: (row: ClaimedJob, name: string, event?: string) =>
        driver.steps.put(
          {
            runId: row.runId,
            name,
            status: 'completed',
            startedAt: 1,
            completedAt: 1,
            attempts: 1,
            ...(event === undefined ? {} : { event }),
          },
          { job: row.name, jobId: row.id, ...claimOf(row) },
        ),
    };
  }

  for (const onConflict of ['dedupe', 'error', 'replace'] as const) {
    test(`${label}: a publish of the run being undone, repeated (${onConflict}), hides no edit`, async () => {
      const { driver, send, claimed, cancel, done } = await queue();
      const [staged, edit] = [uuidV7(), uuidV7()];
      await send(staged, 'red', { onConflict });
      const run = await claimed();
      await done(run, 'charge', OWES_UNDO);
      await driver.nack(run.id, { ...claimOf(run), delayMs: 0, error: 'carrier down' });
      await cancel(staged);
      expect(await send(staged, 'red', { onConflict })).toMatchObject({
        id: staged,
        deduped: true,
      });
      expect(await send(edit, 'blue', { onConflict })).toMatchObject({ id: edit, deduped: false });
      const undo = await claimed();
      await done(undo, 'compensate:charge');
      await cancel(staged);
      expect(await claimed()).toMatchObject({ id: edit, input: { item: 'blue' } });
    });
  }

  // `jobBatch` asks it before it sends: told of nothing, it sent a job of its own once this one was over.
  test(`${label}: holderIds names the job that waits behind a run being undone, until it is dropped`, async () => {
    const { driver, send, claimed, cancel, done } = await queue();
    const [first, waits] = [uuidV7(), uuidV7()];
    const held = async () => {
      const mine = { id: uuidV7(), name: 'checkout', queue: 'default', input: {}, maxAttempts: 9 };
      const asked = [{ ...mine, idempotencyKey: 'o-1', tenantId: 't-1', compensates: true }];
      return (await driver.holderIds?.(asked))?.[0];
    };
    await send(first, 'red');
    const run = await claimed();
    await done(run, 'charge', OWES_UNDO);
    await driver.nack(run.id, { ...claimOf(run), delayMs: 0, error: 'carrier down' });
    expect(await held()).toBe(first);
    await cancel(first);
    // On its way out, with nobody behind it: an enqueue runs after it, as a job of its own.
    expect(await held()).toBeUndefined();
    expect(await send(waits, 'blue')).toMatchObject({ id: waits, deduped: false });
    expect(await held()).toBe(waits);
    expect(await driver.behind?.('checkout', [waits, first])).toEqual([waits]);
    const undo = await claimed();
    await done(undo, 'compensate:charge');
    await cancel(first);
    // Started: a row like any other, under the id it was named by.
    expect(await held()).toBe(waits);
    expect(await driver.behind?.('checkout', [waits])).toEqual([]);
  });

  // An app that keys a table of its own by the run id names the same one on EVERY edit. A run's steps
  // hang off that id, so an edit run under it, the next one or the one after, would replay what an
  // older input's steps answered.
  for (const compensates of [false, true]) {
    test(`${label}: edits naming one run id (compensates: ${compensates}) each run their own steps`, async () => {
      const { driver, send, claimed, done } = await queue();
      const how = { onConflict: 'replace', runId: uuidV7(), compensates } as const;
      await send(uuidV7(), 'v0', how);
      const runs = [how.runId];
      for (const item of ['v1', 'v2', 'v3']) {
        const run = await claimed();
        await done(run, `write ${runs.length}`);
        await driver.nack(run.id, { ...claimOf(run), delayMs: 0, error: 'carrier down' });
        const edit = uuidV7();
        const answer = await send(edit, item, how);
        if (compensates) {
          // The retry it waits behind is the old run, whole, and lists no step for what waits on it.
          expect([answer.id, answer.runId]).toEqual([run.id, run.runId]);
          const written = [`write ${runs.length}`];
          const listed = await driver.steps.list(run.runId);
          expect(listed.map((step) => step.name)).toEqual(written);
          const retry = await claimed();
          expect(retry.runId).toBe(run.runId);
          expect(retry.steps?.map((step) => step.name)).toEqual(written);
          await driver.ack(retry.id, claimOf(retry));
        } else {
          expect(answer.runId).toBe(edit);
        }
        const next = await claimed();
        expect([next.runId, next.input, next.steps]).toEqual([edit, { item }, []]);
        runs.push(next.runId);
        // Back to where a worker finds it: the next round claims it again.
        await driver.nack(next.id, { ...claimOf(next), delayMs: 0, error: 'carrier down' });
      }
      expect(new Set(runs).size).toBe(4);
    });
  }

  for (const onConflict of ['dedupe', 'replace'] as const) {
    test(`${label}: enqueues after a cancel naming one run id (${onConflict}) are not undone with it`, async () => {
      const { driver, send, claimed, cancel, done } = await queue();
      const how = { onConflict, runId: uuidV7() };
      let last = uuidV7();
      await send(last, 'v0', how);
      for (const item of ['v1', 'v2', 'v3']) {
        const run = await claimed();
        await done(run, 'charge', OWES_UNDO);
        await driver.nack(run.id, { ...claimOf(run), delayMs: 0, error: 'carrier down' });
        await cancel(last);
        const next = uuidV7();
        // Its own ids from the start, though the row they name is there only once the undo has ended.
        expect(await send(next, item, how)).toEqual({ id: next, runId: next, deduped: false });
        await done(await claimed(), 'compensate:charge');
        await cancel(last);
        const started = await claimed();
        expect([started.id, started.runId]).toEqual([next, next]);
        expect([started.input, started.steps]).toEqual([{ item }, []]);
        await driver.nack(started.id, { ...claimOf(started), delayMs: 0, error: 'carrier down' });
        last = next;
      }
    });
  }

  // `EnqueueRequest.compensates`: only a WAITING run has an edit recorded behind it.
  test(`${label}: an edit onto a run in progress is the plain dedupe, as for any job`, async () => {
    const { driver, send, claim, claimed } = await queue();
    const [first, edit] = [uuidV7(), uuidV7()];
    await send(first, 'red', { onConflict: 'replace' });
    const run = await claimed();
    expect(await send(edit, 'blue', { onConflict: 'replace' })).toEqual({
      id: first,
      runId: run.runId,
      deduped: true,
    });
    await driver.ack(run.id, claimOf(run));
    expect(await claim()).toBeUndefined();
  });
}

/** Every enqueue here is direct: a store asked for anything is a scenario gone wrong. */
const UNUSED = new Proxy({} as Parameters<typeof outboxJobsFacade>[0]['store'], {
  get: () => expect.unreachable('nothing is staged'),
});
