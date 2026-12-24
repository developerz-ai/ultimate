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

  // An app that keys a table of its own by the run id names the same one on every edit. The steps of
  // a run hang off that id, so the edit would replay what the old input's steps answered.
  for (const compensates of [false, true]) {
    test(`${label}: an edit naming the run it replaces (compensates: ${compensates}) runs its own steps`, async () => {
      const { driver, send, claimed, done } = await queue();
      const how = { onConflict: 'replace', runId: uuidV7(), compensates } as const;
      await send(uuidV7(), 'red', how);
      const run = await claimed();
      await done(run, 'write');
      await driver.nack(run.id, { ...claimOf(run), delayMs: 0, error: 'carrier down' });
      const answer = await send(uuidV7(), 'blue', how);
      if (compensates) {
        // The retry it waits behind is the old run, whole, and lists no step for what waits on it.
        expect(answer.runId).toBe(how.runId);
        const listed = await driver.steps.list(how.runId);
        expect(listed.map((step) => step.name)).toEqual(['write']);
        const retry = await claimed();
        expect([retry.runId, retry.steps?.map((step) => step.name)]).toEqual([
          how.runId,
          ['write'],
        ]);
        await driver.ack(retry.id, claimOf(retry));
      }
      const next = await claimed();
      expect([next.input, next.steps]).toEqual([{ item: 'blue' }, []]);
      expect(next.runId).not.toBe(how.runId);
      if (!compensates) expect(answer.runId).toBe(next.runId);
    });
  }

  for (const onConflict of ['dedupe', 'replace'] as const) {
    test(`${label}: an enqueue after a cancel, naming the run cancelled (${onConflict}), is not undone with it`, async () => {
      const { driver, send, claimed, cancel, done } = await queue();
      const [first, runId] = [uuidV7(), uuidV7()];
      await send(first, 'red', { runId });
      const run = await claimed();
      await done(run, 'charge', OWES_UNDO);
      await driver.nack(run.id, { ...claimOf(run), delayMs: 0, error: 'carrier down' });
      await cancel(first);
      const answer = await send(uuidV7(), 'blue', { onConflict, runId });
      await done(await claimed(), 'compensate:charge');
      await cancel(first);
      const next = await claimed();
      expect([next.input, next.steps]).toEqual([{ item: 'blue' }, []]);
      expect([answer.id, answer.runId]).toEqual([next.id, next.runId]);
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
