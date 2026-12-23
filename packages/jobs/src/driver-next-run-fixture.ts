// A checkout edited while its retry waits, run by the real worker body on every driver: memory
// (`driver-parity-next-run.test.ts`), Postgres (`driver-pg-next-run.job.test.ts`) and Redis
// (`driver-redis-next-run.live.test.ts`). The old order is charged and shipped, or charged and
// refunded; then the edit runs, whole and once — a worker that dies on the way included.

import { afterEach, expect, test } from 'bun:test';
import { ctxOf } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { ClaimedJob, JobDriver } from './driver';
import { executeJob } from './execute';
import type { JobHandle } from './job';
import { job, resetJobs } from './job';
import { outboxJobsFacade, resetJobsFacade, setJobsFacade } from './outbox';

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
}

/** Every enqueue here is direct: a store asked for anything is a scenario gone wrong. */
const UNUSED = new Proxy({} as Parameters<typeof outboxJobsFacade>[0]['store'], {
  get: () => expect.unreachable('nothing is staged'),
});
