// Every way a run of a `compensates: true` job can end without succeeding, one table over memory
// (`saga-endings.test.ts`), Postgres (`.job.test.ts`) and Redis (`.live.test.ts`). The promise under
// each row: a completed step is undone, last in first out, once it is known the run will not finish,
// and a finished undo is never run again.

import { afterEach, expect, test } from 'bun:test';
import { ctxOf, tryUseContext } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { ClaimedJob, JobDriver } from './driver';
import { installJobDriver, resetJobDriver } from './driver';
import { JobDrainedError } from './errors';
import { executeJob } from './execute';
import type { JobExecution } from './execute-result';
import type { FakeTime } from './fake-time-fixture';
import type { AnyJobHandle, JobDefinition, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { cancelJobFor } from './job-status';
import { memoryLeaseStore } from './leases';
import { type JobLimiter, limiter, resetLimiters } from './limiter';
import { limiterLeaseKey } from './limiter-gate';
import { withLimiter } from './limiter-spend';
import { enqueuedAttempts } from './retry';

export interface EndingsHarness {
  /** A store with no rows a scenario could mistake for its own. */
  driver(): Promise<JobDriver>;
  /** The instant the store's claim reads as now, in epoch ms. */
  now(driver: JobDriver): Promise<number>;
  /** Time passing as the store sees it. */
  elapse(driver: JobDriver, ms: number): Promise<void>;
  readonly time: FakeTime;
}

const ORG = '0190a0a0-0000-7000-8000-0000000000a1';
const LEASE_MS = 30_000;
const HOUR = 3_600_000;

type Order = { readonly org: string };
type Undone = 'release' | 'refund';

/** What one row of the table can reach. */
interface Saga {
  readonly driver: JobDriver;
  readonly effects: string[];
  /** The body's attempt number, for a script that differs by try. */
  attempt: number;
  readonly jobId: () => string;
  /** The body, or a compensator, is parked for good: time may now be moved without racing it. */
  hang(): Promise<never>;
  /** The body ends short of a step it owes: the unwind waits for it, so time may be moved. */
  waits(): void;
  /** The process ends here: the attempt settles nothing, and its lease lapses. */
  die(): Promise<never>;
  /** The worker's drain cut-off. */
  drain(): void;
  cancel(): Promise<string | undefined>;
  /** `x jobs cancel`, where the driver has an operator's surface. */
  stop(): Promise<unknown>;
  readonly vendor: () => JobLimiter;
  /** The vendor's one slot, taken by a peer elsewhere in the fleet, or given back. */
  peer(holds: boolean): Promise<void>;
}

interface Ending {
  readonly name: string;
  readonly job?: Partial<JobDefinition<Order, unknown>> | ((saga: Saga) => object);
  readonly attempts?: number;
  readonly expiresInMs?: number;
  /** Between the steps `charge` and `reserve`. */
  readonly between?: (saga: Saga) => unknown;
  readonly ship: (saga: Saga, args: JobRunArgs<Order>) => unknown;
  /** Runs before the named undo has its effect. */
  readonly undoing?: (saga: Saga, undo: Undone) => unknown;
  /** After attempt `n` (from 1) has ended. */
  readonly after?: (saga: Saga, n: number) => unknown;
  readonly effects: readonly string[];
  readonly state: 'dead' | 'failed' | 'cancelled';
}

/** A peer's slot, held past every try a row can take: days go by between two of them. */
const HELD_MS = 365 * 24 * HOUR;

/** What goes wrong in the world outside the job: input to the worker, never a test's verdict. */
class CarrierDown extends Error {
  constructor() {
    super('carrier down');
    this.name = 'CarrierDown';
  }
}

const down = (): never => {
  throw new CarrierDown();
};
const UNDONE = ['release', 'refund'] as const;

/** What the attempt that ended the row answers. A cancel is said beside the outcome, never by one. */
const ANSWERED: ReadonlyMap<Ending['state'], Pick<JobExecution, 'outcome' | 'cancelled'>> = new Map(
  [
    ['dead', { outcome: 'dead-lettered' }],
    ['failed', { outcome: 'dropped' }],
    ['cancelled', { outcome: 'interrupted', cancelled: true }],
  ],
);

const ENDINGS: readonly Ending[] = [
  {
    name: 'its attempts are spent',
    attempts: 2,
    ship: down,
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'dead',
  },
  {
    name: 'its attempts are spent, and the job keeps no dead letter',
    job: { retry: { attempts: 1, jitter: 'none', deadLetter: false } },
    ship: down,
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'failed',
  },
  {
    name: 'the last try fails before it is back at a step an earlier one completed',
    attempts: 2,
    between: (saga) => {
      if (saga.attempt !== 2) return;
      saga.waits();
      down();
    },
    ship: down,
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'dead',
  },
  {
    name: 'timeout, between two steps',
    job: { timeout: 1_000 },
    between: (saga) => saga.hang(),
    ship: down,
    effects: ['charge', 'refund'],
    state: 'dead',
  },
  {
    name: 'timeout, between two steps, short of one an earlier try completed',
    attempts: 2,
    job: { timeout: 1_000 },
    between: (saga) => (saga.attempt === 2 ? saga.hang() : undefined),
    ship: down,
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'dead',
  },
  {
    name: 'timeout, inside a step that never reads its signal',
    job: { timeout: 1_000 },
    ship: (saga) => saga.hang(),
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'dead',
  },
  {
    name: 'stepTimeout',
    job: { stepTimeout: 1_000 },
    ship: (saga) => saga.hang(),
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'dead',
  },
  {
    name: 'a compensator that hangs once is cut by the job timeout and tried again',
    job: { timeout: 1_000 },
    ship: down,
    undoing: (saga, undo) =>
      undo === 'refund' && saga.effects.at(-1) === 'release' && saga.attempt === 1
        ? saga.hang()
        : undefined,
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'dead',
  },
  {
    name: 'cancel, while a retry waits',
    attempts: 3,
    ship: down,
    after: (saga, n) => (n === 1 ? saga.cancel() : undefined),
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'cancelled',
  },
  {
    name: 'cancel, while the run sleeps',
    ship: (_saga, { step }) => step.sleep('3d'),
    after: (saga, n) => (n === 1 ? saga.cancel() : undefined),
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'cancelled',
  },
  {
    name: 'cancel, while a worker is running it',
    attempts: 3,
    ship: async (saga) => {
      await saga.cancel();
      return 'too late: nobody records it';
    },
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'cancelled',
  },
  {
    name: "an operator's cancel, while a worker is running it",
    attempts: 3,
    ship: async (saga) => {
      await saga.stop();
      return 'too late: nobody records it';
    },
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'cancelled',
  },
  {
    name: 'its expiresAt passes after it started',
    attempts: 2,
    expiresInMs: 60_000,
    ship: down,
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'dead',
  },
  {
    name: 'a deploy cuts it at the drain budget, and the next worker fails it',
    ship: (saga) => {
      if (saga.attempt === 1 && !saga.effects.includes('drained')) {
        saga.effects.push('drained');
        saga.drain();
      }
      return down();
    },
    effects: ['charge', 'reserve', 'drained', ...UNDONE],
    state: 'dead',
  },
  {
    name: 'the process is killed past the drain budget, on its last try',
    ship: (saga) => saga.die(),
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'dead',
  },
  {
    name: 'a deploy cuts the compensation itself: the finished undo is not run again',
    ship: down,
    undoing: (saga, undo) => {
      if (undo === 'refund' && !saga.effects.includes('drained')) {
        saga.effects.push('drained');
        saga.drain();
        down();
      }
    },
    effects: ['charge', 'reserve', 'release', 'drained', 'refund'],
    state: 'dead',
  },
  {
    name: 'a crash during the compensation: it resumes at the undo it died in',
    ship: down,
    undoing: (saga, undo) => {
      if (undo !== 'refund' || saga.effects.includes('killed')) return undefined;
      saga.effects.push('killed');
      return saga.die();
    },
    effects: ['charge', 'reserve', 'release', 'killed', 'refund'],
    state: 'dead',
  },
];

/** The rows that need a lease store: every driver but Redis keeps one, which borrows memory's. */
const LIMITED: readonly Ending[] = [
  {
    name: 'its own limiter refuses the try that would undo it, longer than the tries last',
    job: (saga) => ({ limiter: saga.vendor() }),
    ship: down,
    // The first try undoes the reservation and no more; the rest never get past the limiter.
    undoing: (saga, undo) => (undo === 'refund' && saga.attempt === 1 ? down() : undefined),
    after: (saga, n) => saga.peer(n < 6),
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'dead',
  },
  {
    name: 'a compensator is rate limited, longer than the tries last',
    ship: async (saga) => {
      await saga.peer(true);
      return down();
    },
    undoing: (saga, undo) =>
      undo === 'refund' ? withLimiter(saga.vendor(), () => undefined) : undefined,
    after: (saga, n) => (n === 6 ? saga.peer(false) : undefined),
    effects: ['charge', 'reserve', ...UNDONE],
    state: 'dead',
  },
];

export function sagaEndings(label: string, harness: EndingsHarness): void {
  const { time } = harness;
  afterEach(() => {
    resetJobs();
    resetLimiters();
    resetJobDriver();
  });

  /** Drives the job until its row ends, one attempt per claim, time passing in between. */
  async function drive(ending: Ending) {
    const base = await harness.driver();
    const driver: JobDriver =
      base.leases === undefined ? { ...base, leases: memoryLeaseStore() } : base;
    installJobDriver(driver);
    let jobId = '';
    let parked = false;
    let dying = false;
    let worker = new AbortController();
    const park = (): Promise<never> => {
      parked = true;
      return new Promise<never>(() => undefined);
    };
    const saga: Saga = {
      driver,
      effects: [],
      attempt: 0,
      jobId: () => jobId,
      hang: park,
      waits: () => {
        parked = true;
      },
      die: () => {
        dying = true;
        return park();
      },
      drain: () => worker.abort(new JobDrainedError({ workerId: 'w', signal: 'SIGTERM' })),
      cancel: async () => (await cancelJobFor(driver, { jobId, tenantId: ORG }))?.state,
      stop: async () => (await driver.introspect?.cancel?.(jobId, 'by hand')) ?? saga.cancel(),
      vendor: () => limiter('vendor', { concurrency: 1 }),
      peer: async (holds) => {
        const key = limiterLeaseKey('vendor', 'concurrency');
        const [holder] = (await driver.leases?.holders(key)) ?? [];
        if (holds && holder === undefined)
          lease = await driver.leases?.acquire(key, 1, HELD_MS, 'peer');
        if (!holds && lease !== undefined) await driver.leases?.release(lease);
      },
    };
    let lease: Awaited<ReturnType<NonNullable<JobDriver['leases']>['acquire']>>;
    const tenants = new Set<string | undefined>();
    const answers: Pick<JobExecution, 'outcome' | 'cancelled'>[] = [];
    const undo =
      (name: Undone) =>
      async (_output: unknown, { signal }: { signal: AbortSignal }) => {
        tenants.add(tryUseContext()?.actor.orgId ?? undefined);
        // The body's deadline is not the undo's: neither signal it reads is one that already passed.
        expect([signal.aborted, tryUseContext()?.signal.aborted]).toEqual([false, false]);
        await ending.undoing?.(saga, name);
        saga.effects.push(name);
      };
    const declared = typeof ending.job === 'function' ? ending.job(saga) : ending.job;
    const handle = job<Order>({
      name: 'checkout',
      tenant: ({ org }) => org,
      input: t.object({ org: t.string }),
      idempotencyKey: () => 'o-1',
      compensates: true,
      retry: { attempts: ending.attempts ?? 1, backoff: 'fixed', delay: 1_000, jitter: 'none' },
      ...declared,
      run: async (args) => {
        const { step } = args;
        saga.attempt = args.attempt;
        await step.run('charge', () => saga.effects.push('charge'), { compensate: undo('refund') });
        await ending.between?.(saga);
        await step.run('reserve', () => saga.effects.push('reserve'), {
          compensate: undo('release'),
        });
        // `sleep` is a step of its own; everything else a row does happens inside `ship`.
        if (ending.name.includes('sleeps')) return ending.ship(saga, args);
        return step.run('ship', () => ending.ship(saga, args) as Promise<string>);
      },
    }) as unknown as AnyJobHandle;
    jobId = (
      await driver.enqueue({
        name: handle.name,
        queue: 'default',
        input: { org: ORG },
        idempotencyKey: 'o-1',
        tenantId: ORG,
        maxAttempts: enqueuedAttempts(handle.retry, true),
        ...(ending.expiresInMs === undefined
          ? {}
          : { expiresAt: (await harness.now(driver)) + ending.expiresInMs }),
      })
    ).id;

    const state = async (): Promise<string | undefined> =>
      (await driver.tenantJobs?.status({ jobId, tenantId: ORG }))?.state;
    for (let tries = 1; tries <= 20; tries += 1) {
      const [claimed] = await driver.claim({
        queues: ['default'],
        limit: 1,
        visibilityTimeoutMs: LEASE_MS,
        workerId: 'w',
      });
      if (claimed === undefined) break;
      worker = new AbortController();
      parked = false;
      dying = false;
      await attempt(driver, claimed, handle, worker.signal);
      await ending.after?.(saga, tries);
      // Past the lease a dead worker held, any backoff, and the three days a run may sleep.
      await harness.elapse(driver, ending.expiresInMs === undefined ? 4 * 24 * HOUR : 2 * HOUR);
    }
    const last = answers.pop();
    // Only the attempt that ended the row says so: not the one a cancel or a deploy cut short.
    expect(answers.filter((answer) => answer.cancelled !== undefined)).toEqual([]);
    return { effects: saga.effects, state: await state(), tenants: [...tenants], last };

    /** One attempt, to its end or to the instant the process dies in it. */
    async function attempt(
      real: JobDriver,
      claimed: ClaimedJob,
      of: AnyJobHandle,
      signal: AbortSignal,
    ): Promise<void> {
      const running = executeJob({
        driver: real,
        claimed,
        handle: of,
        ctx: ctxOf({ role: 'worker', buildId: 'test', signal }),
      });
      let ended = false;
      const watched = running.finally(() => {
        ended = true;
      });
      watched.catch(() => undefined);
      // The store answers on its own time, so no timer moves until the run is over or parked.
      while (!ended && !dying) {
        if (parked) await time.advance(100, 100);
        else await time.flush(1);
        if (parked && ended) break;
      }
      if (dying) return;
      const { outcome, cancelled } = await watched;
      answers.push({ outcome, ...(cancelled === undefined ? {} : { cancelled }) });
    }
  }

  for (const ending of ENDINGS) {
    test(`${label}: undone when ${ending.name}`, async () => {
      expect(await drive(ending)).toEqual({
        effects: [...ending.effects],
        state: ending.state,
        tenants: [ORG],
        last: ANSWERED.get(ending.state),
      });
    });
  }
  for (const ending of LIMITED) {
    test(`${label}: undone though ${ending.name}`, async () => {
      expect(await drive(ending)).toEqual({
        effects: [...ending.effects],
        state: ending.state,
        tenants: [ORG],
        last: ANSWERED.get(ending.state),
      });
    });
  }
}
