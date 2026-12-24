// The queue broken on purpose, one promise at a time: the proof the simulator can fail. Each is the
// memory store with one answer or one write bent, the first four as this package shipped them until
// 2026-12, beside a seed whose program walks into it.

import type { ClaimedJob, JobDriver } from './driver';
import type { SimRuleName } from './sim-rules-fixture';
import type { SimBackend, SimStore } from './sim-store-fixture';
import { memorySimStore } from './sim-store-fixture';
import type { StepRecord } from './steps';

type Bend = (driver: JobDriver) => Partial<JobDriver>;

export interface SimMutant {
  readonly what: string;
  /** A promise the seed's run breaks, and keeps on the driver as it is. */
  readonly rule: SimRuleName;
  readonly seed: number;
  readonly store: SimStore;
}

const bent = (bend: (backend: SimBackend) => Partial<SimBackend>): SimStore => ({
  name: 'memory, broken',
  open: async (clock, between) => {
    const backend = await memorySimStore.open(clock, between);
    return { ...backend, ...bend(backend) };
  },
});

const bentDriver = (bend: Bend): SimStore =>
  bent(({ driver }) => ({ driver: { ...driver, ...bend(driver) } }));

/** Every claim as it was handed out, for a mutant that must know what the row held. */
const watched = (
  driver: JobDriver,
): { readonly last: Map<string, ClaimedJob>; readonly claim: JobDriver['claim'] } => {
  const last = new Map<string, ClaimedJob>();
  return {
    last,
    claim: async (options) => {
      const rows = await driver.claim(options);
      for (const row of rows) last.set(row.id, row);
      return rows;
    },
  };
};

export const SIM_MUTANTS: readonly SimMutant[] = [
  {
    what: 'a started run handed back uncounted keeps its expiry',
    rule: 'started-run-expired',
    seed: 4,
    store: bentDriver((driver) => ({
      nack: (id, by) => driver.nack(id, { ...by, unstarted: by.countsAsAttempt === false }),
    })),
  },
  {
    what: 'a run held back by a cap loses its expiry',
    rule: 'expired-run-started',
    seed: 294,
    store: bentDriver((driver) => ({
      nack: (id, by) => driver.nack(id, { ...by, unstarted: false }),
    })),
  },
  {
    what: 'a debounce onto a waiting retry keeps the steps of the input it replaced',
    rule: 'old-input-replayed',
    seed: 272,
    store: bentDriver((driver) => {
      const { last, claim } = watched(driver);
      return {
        claim,
        enqueue: async (request) => {
          const result = await driver.enqueue(request);
          const before = last.get(result.id);
          if (result.deduped && before !== undefined && before.runId !== result.runId) {
            for (const step of await driver.steps.list(before.runId)) {
              await driver.steps.put({ ...step, runId: result.runId });
            }
          }
          return result;
        },
      };
    }),
  },
  {
    what: 'a debounce cuts a compensating run short',
    rule: 'saga-unfinished',
    seed: 353,
    store: bentDriver((driver) => ({
      enqueue: (request) => driver.enqueue({ ...request, compensates: false }),
    })),
  },
  {
    what: 'the write of a completed step is answered, and not kept',
    rule: 'step-ran-again',
    seed: 9,
    store: bentDriver((driver) => ({
      steps: {
        ...driver.steps,
        put: async (record: StepRecord, by) => {
          if (record.status !== 'completed' || record.name !== 's0') {
            await driver.steps.put(record, by);
          }
        },
      },
    })),
  },
  {
    what: 'a settle is fenced on the row and not on the claim',
    rule: 'stale-claim-wrote',
    seed: 76,
    store: bentDriver((driver) => {
      const { last, claim } = watched(driver);
      const holder = (id: string) => {
        const row = last.get(id);
        return row === undefined ? {} : { workerId: row.claimedBy, claim: row.claim };
      };
      return {
        claim,
        ack: (id, by) => driver.ack(id, { ...by, ...holder(id) }),
        nack: (id, by) => driver.nack(id, { ...by, ...holder(id) }),
      };
    }),
  },
  {
    what: 'a cap lets one more in',
    rule: 'over-cap',
    seed: 188,
    store: bentDriver((driver) => {
      const leases = driver.leases;
      if (leases === undefined) return {};
      return {
        leases: {
          ...leases,
          acquire: (key, limit, ttlMs, holder) =>
            leases.acquire(key, key.startsWith('job') ? limit + 1 : limit, ttlMs, holder),
        },
      };
    }),
  },
  {
    what: 'a cancel is answered and not written',
    rule: 'ran-after-ending',
    seed: 91,
    store: bentDriver((driver) => {
      const jobs = driver.tenantJobs;
      if (jobs === undefined) return {};
      return {
        tenantJobs: {
          ...jobs,
          cancel: async (query) => {
            const row = await jobs.status(query);
            return row === undefined ? undefined : { ...row, state: 'cancelled' as const };
          },
        },
      };
    }),
  },
  {
    what: 'a retry is put off for good',
    rule: 'never-ended',
    seed: 1,
    store: bentDriver((driver) => ({
      nack: (id, by) => driver.nack(id, { ...by, delayMs: by.delayMs === 0 ? 0 : 1e12 }),
    })),
  },
  {
    what: 'a key holds no second enqueue back',
    rule: 'two-live-rows',
    seed: 1,
    store: bentDriver((driver) => ({
      enqueue: (request) =>
        driver.enqueue({ ...request, idempotencyKey: crypto.randomUUID(), onConflict: 'dedupe' }),
    })),
  },
  {
    what: 'nobody re-drives the hook a dead worker owed',
    rule: 'hook-untold',
    seed: 212,
    store: bentDriver((driver) => {
      const debt = driver.settleDebt;
      if (debt === undefined) return {};
      return {
        settleDebt: {
          clear: debt.clear,
          takeLost: async (jobs, limit) => {
            for (const row of await debt.takeLost(jobs, limit))
              await debt.clear(row.id, row.claim ?? 0);
            return [];
          },
        },
      };
    }),
  },
  {
    what: 'the relay marks a row published before it is',
    rule: 'never-published',
    seed: 239,
    store: bent((backend) => ({
      outbox: (relay) => {
        const store = backend.outbox(relay);
        return {
          ...store,
          claim: async (limit, options) => {
            const rows = await store.claim(limit, options);
            for (const row of rows) await store.markPublished(row.id, 0, row.claimedBy);
            return rows;
          },
        };
      },
    })),
  },
];
