// A test run's share of the machine: each batch re-plans against the memory free now, reserves its
// per-worker figure in the machine ledger (`heavy-ledger.ts`) and takes the width the core cap and
// the ledger allow, so a second run narrows or queues instead of doubling its memory. Each batch's
// workers are sampled, and their peaks feed the next plan (`worker-peaks.ts`).

import type { WorkerLease } from './heavy';
import { leaseWorkers } from './heavy';
import type { HeavyEnv } from './heavy-env';
import {
  E2E_LANE_PEAK_MB,
  REPO_E2E_PEAK_MB,
  TEST_RUN_BASE_MB,
  TEST_WORKER_PEAK_MB,
} from './heavy-weights';
import { liveAvailableBytes } from './memory-limit';
import { liveWidth, workerFigure } from './test-workers';
import { e2eBesideLive } from './verify-e2e-lane';
import { recordWorkerPeaks, watchWorkers } from './worker-peaks';

const MIB = 2 ** 20;

/** `0` turns the lease off for one run; the ledger's own switch is `ULTIMATE_HEAVY_MEMORY=0`. */
export const SLOTS_ENV = 'ULTIMATE_TEST_SLOTS';

export type MachineLease = (want: number) => Promise<WorkerLease>;

/**
 * What a run of this suite reserves: a browser lane is one measured whole; a worker, its figure.
 * `root` tells a package monorepo's e2e, which boots and builds apps of its own, from an app's.
 */
export const suiteWeight = (
  type: string | undefined,
  perWorkerBytes?: number,
  root?: string,
): { readonly unitMb: number; readonly baseMb: number } =>
  type === 'e2e'
    ? {
        unitMb: root !== undefined && e2eBesideLive({ root }) ? REPO_E2E_PEAK_MB : E2E_LANE_PEAK_MB,
        baseMb: 0,
      }
    : {
        unitMb:
          perWorkerBytes === undefined ? TEST_WORKER_PEAK_MB : Math.ceil(perWorkerBytes / MIB),
        baseMb: TEST_RUN_BASE_MB,
      };

export interface LeaseInput {
  readonly cwd: string;
  readonly label: string;
  readonly type?: string;
  /** An explicit `--workers`: that width, waited for, no core cap and no live narrowing. */
  readonly exact?: boolean;
  /** The plan's per-worker figure (`worker-peaks.ts`); the ledger reserves this much a worker. */
  readonly perWorkerBytes?: number;
  /**
   * Where this run's worker peaks are recorded (`suiteKey`). Set only for a run over the WHOLE
   * suite: a filtered, sampled, affected or sharded run's few files are not the suite's cost.
   */
  readonly suite?: string;
  /** Memory a new worker could get now; injected for a test. */
  readonly available?: () => number;
}

/** Up to `want` workers for one batch; only non-exact, ledger-backed leases narrow against live memory. */
export const machineLease = (env: HeavyEnv, input: LeaseInput): MachineLease | undefined =>
  env[SLOTS_ENV] === '0'
    ? undefined
    : async (want) => {
        const perWorker = workerFigure(input.perWorkerBytes);
        const lease = await leaseWorkers(want, {
          label: input.label,
          cwd: input.cwd,
          env,
          ...suiteWeight(input.type, input.perWorkerBytes, input.cwd),
          ...(input.exact === true ? { exact: true } : {}),
        });
        // Live memory is read once admission is GRANTED, not before the queue: a batch narrowed
        // by a holder that has since exited would otherwise run narrow on a machine now free.
        const count =
          input.exact === true || lease.dir === undefined
            ? lease.count
            : liveWidth(lease.count, (input.available ?? liveAvailableBytes)(), perWorker);
        // Narrowed by live memory: shrink the reservation to the width it got, so a batch queued
        // behind this one is not held back by workers this one never runs (#1468).
        if (count < lease.count) {
          try {
            await lease.shrink?.(count);
          } catch (error) {
            // Nobody else holds the locked descriptor: an unreleased lease would pin the ledger.
            lease.release();
            throw error;
          }
        }
        const { dir } = lease;
        const suite = input.suite;
        if (dir === undefined || suite === undefined) return { ...lease, count };
        // A narrowed batch may run as several processes under this one lease, one after another:
        // each is sampled, and a finished one's sampler stops when the next process spawns.
        const peaks: number[] = [];
        let stop: (() => readonly number[]) | undefined;
        return {
          ...lease,
          count,
          watch: (pid: number) => {
            peaks.push(...(stop?.() ?? []));
            stop = watchWorkers(pid);
          },
          release: () => {
            peaks.push(...(stop?.() ?? []));
            lease.release();
            try {
              recordWorkerPeaks(dir, suite, peaks);
            } catch {
              // A store that cannot be written costs the next plan its measurement, never this run.
            }
          },
        };
      };
