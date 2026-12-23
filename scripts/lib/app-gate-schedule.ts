// How many tracked apps `reference-app-gate.ts` builds and verifies side by side, and the one
// condition that puts the gates back in single file. Scheduling only: what a gate judges is the
// gate's, and the pool that answers in input order is `coverage-schedule.ts`'s `leasePool`.

import type { Runner } from '@ultimat3/cli';
import { MEMORY_BUDGET_ENV, PARENT_RESERVE_BYTES } from '../../packages/cli/src/test-workers';
import { TEST_PROOF_ENV } from '../../packages/testing/src/test-proof';

/**
 * What one app's gate occupies while it runs: its own `x verify` parent, a `tsc`, biome, a static
 * build, Chrome for `e2e`. Its TEST workers are not counted here — they lease from the machine's
 * slot pool (`packages/cli/src/test-slots.ts`) whichever gate asks, so two gates side by side share
 * that budget rather than doubling it.
 */
export const CORES_PER_APP = 4;

/** A caller with no memory reading at all keeps the historical CPU-only plan. */
const GATE_CEILING_BYTES = Number.POSITIVE_INFINITY;

/** The rest of that footprint in memory: the parent holds the app loaded, the build holds it again. */
export const BYTES_PER_APP = 8 * 1024 ** 3;

/**
 * `--jobs N`, or the default the machine affords: one app per `CORES_PER_APP` cores and per
 * `BYTES_PER_APP` of RAM, at least one. `undefined` is a value that does not parse — the caller
 * refuses it, because a typo read as "the default" is a run sized for a machine nobody described.
 */
export function appJobs(
  raw: string | boolean | undefined,
  cpus: number,
  totalBytes: number,
  plannedJobs = Number.POSITIVE_INFINITY,
): number | undefined {
  let requested = plannedJobs;
  if (raw !== undefined) {
    const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
    if (!Number.isInteger(n) || n < 1) return undefined;
    requested = Math.min(requested, n);
  }
  const cores = !Number.isNaN(cpus) && cpus > 0 ? Math.trunc(cpus) : 1;
  const byCores = Math.max(1, Math.floor(cores / CORES_PER_APP));
  // The caller passes an effective cap, finite even when the cgroup is unlimited: falling back to
  // host RAM would undo the sizing. Only a caller with no reading at all keeps the CPU-only plan.
  const bytes = Number.isFinite(totalBytes) ? Math.max(0, totalBytes) : GATE_CEILING_BYTES;
  const byMemory = Math.max(1, Math.floor(bytes / BYTES_PER_APP));
  return Math.max(1, Math.min(requested, byCores, byMemory));
}

/** The nested override is net of the child's own parent reserve. Never pass zero as unlimited. */
export function appChildRunner(run: Runner, availableBytes: number, jobs: number): Runner {
  const slice = Math.min(BYTES_PER_APP, Math.floor(availableBytes / jobs));
  const grant = Math.max(1, slice - PARENT_RESERVE_BYTES);
  return (command, options) =>
    run(command, {
      ...options,
      env: { ...options.env, [MEMORY_BUDGET_ENV]: String(grant) },
    });
}

/** What every build and gate of a tracked app runs under, over the grant `appChildRunner` gave it. */
export const trackedAppChild =
  (run: Runner): Runner =>
  (command, { env, ...options }) =>
    run(command, {
      ...options,
      env: {
        ...env,
        ULTIMATE_APP_GATE_CHILD: '1',
        // Non-test pools inherit the same per-app grant as the test workers.
        ULTIMATE_LANE_BYTES: env?.[MEMORY_BUDGET_ENV],
        // Held to what every app meets from the next major (`packages/testing/src/test-proof.ts`).
        [TEST_PROOF_ENV]: 'strict',
      },
    });

/**
 * The service URLs set in `env`, of `keys` (`coverage-schedule.ts`'s `serviceKeys`: every line of
 * `docker/test-services.env`, plus `DATABASE_URL`). Each names ONE server for every app: two
 * gates on one `TEST_DATABASE_URL` clone and `DROP … WITH (FORCE)` the same
 * `ultimate_test_template_w<N>` (`packages/testing/src/template-db.ts`), and a live suite's
 * replication slot is named per cluster, not per database.
 */
export const sharedServices = (
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): readonly string[] => keys.filter((key) => (env[key] ?? '') !== '');

/** How many GATES run at once: `jobs`, or one while any service is shared. Builds never share one. */
export const gateWidth = (jobs: number, shared: readonly string[]): number =>
  shared.length > 0 ? 1 : jobs;
