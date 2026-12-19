// What the boot reads of `jobs.*` off the app's own `app.config.ts`: the queues a `worker` serves
// and the per-CONTAINER slots each gets (a supervised child's share: `runtime-jobs-share.ts`),
// and `WORKER_QUEUES` off the Deployment's env (issues #673, #676). The retry of a job that declares
// none is every role's: `runtime-jobs-retry.ts`.

import type { AppConfig, JobsConcurrency, SupervisedChild } from '@ultimat3/core';
import {
  ConfigInvalidError,
  renderCauseValue,
  renderFixShellArg,
  supervisedChild,
  UltimateError,
} from '@ultimat3/core';
import { poolMaxFromEnv } from '@ultimat3/db';
import { DEFAULT_QUEUE, registeredJobs, type WorkerOptions } from '@ultimat3/jobs';
import type { Env } from './runtime-bindings';
import {
  growWorkerPool,
  installedPoolMax,
  recheckWorkerPool,
  servedSlots,
} from './runtime-jobs-pool';
import { childWorkerShare } from './runtime-jobs-share';

/** The env key a worker Deployment names its queues with: `WORKER_QUEUES=banks,banks-long`. */
export const WORKER_QUEUES_ENV = 'WORKER_QUEUES';

/** What the worker takes from the config. An absent number keeps the worker's own default. */
export interface WorkerConfig {
  readonly queues: readonly string[];
  /**
   * `true` when `WORKER_QUEUES` named `queues`: they are served EXACTLY, never widened by the
   * queues registered jobs are enqueued on. `false` is the union `workerQueuesFor` explains.
   */
  readonly exact: boolean;
  /**
   * `jobs.queues` as the app configured them, kept when `WORKER_QUEUES` replaced `queues`: with
   * the registered jobs' queues, the set an exact entry must belong to (`refuseUnknownQueues`).
   */
  readonly configured: readonly string[];
  /** Per CONTAINER: a supervised child runs its `child` share of each total. */
  readonly concurrency: JobsConcurrency | undefined;
  /** `jobs.maxInFlight`: runs across every queue the container serves. Unset: no cap. */
  readonly maxInFlight?: number | undefined;
  readonly visibilityTimeoutMs: number | undefined;
  /** `ULTIMATE_CHILD`, read once: absent when this process is the container's only one. */
  readonly child?: SupervisedChild | undefined;
  /**
   * The slots the boot sized this worker's pool for (`ROLE=worker` only; `x dev` runs every role on
   * one pool): read here, before the app loads, as `startDb` reads them. The start re-judges the
   * pool only when its served slots outgrew these (`recheckWorkerPool`).
   */
  readonly sizedSlots?: number | undefined;
  /**
   * `true` when the framework chose the pool — `DATABASE_POOL_MAX` unset and no supervisor, whose
   * children are handed one — so the start GROWS it to fit (`growWorkerPool`) instead of warning.
   */
  readonly poolDerived?: boolean | undefined;
}

/** A root with no `app.config.ts`: no queue of its own, and the worker's own timings. */
const NO_WORKER_CONFIG: WorkerConfig = Object.freeze({
  queues: [],
  exact: false,
  configured: [],
  concurrency: undefined,
  maxInFlight: undefined,
  visibilityTimeoutMs: undefined,
});

/**
 * `WORKER_QUEUES`, read: `undefined` when unset or blank (`ROLE`'s rule — an empty value is a
 * template that said nothing), else its names trimmed and deduplicated in the order written. An
 * empty entry (`banks,,long`) is REFUSED, not skipped: it is a queue somebody meant to name, and
 * the worker that dropped it would leave that queue's jobs waiting with nothing in the log.
 */
export function workerQueuesFromEnv(env: Env): readonly string[] | undefined {
  const raw = env[WORKER_QUEUES_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  const names = raw.split(',').map((name) => name.trim());
  const named = [...new Set(names.filter((name) => name !== ''))];
  if (!names.includes('')) return named;
  throw new ConfigInvalidError({
    cause: `${WORKER_QUEUES_ENV} ${renderCauseValue(raw)} contains an empty queue name — every comma-separated entry must name a queue`,
    fix: `WORKER_QUEUES=${renderFixShellArg(named.join(','), '<queue>,<queue>')}   # on this Deployment; or unset WORKER_QUEUES to serve jobs.queues and every registered job's queue`,
    meta: { key: WORKER_QUEUES_ENV },
  });
}

/**
 * What the boot reads of `jobs.*` for the worker, once. It installs nothing: the default retry is
 * every role's, so the boot calls `installJobsRetry` itself (`runtime-jobs-retry.ts`, `startQueue`).
 */
export function workerConfigOf(config: AppConfig | undefined, env: Env = {}): WorkerConfig {
  const fromEnv = workerQueuesFromEnv(env);
  const base =
    config === undefined
      ? NO_WORKER_CONFIG
      : {
          queues: config.jobs.queues,
          exact: false,
          configured: config.jobs.queues,
          concurrency: config.jobs.concurrency,
          maxInFlight: config.jobs.maxInFlight,
          visibilityTimeoutMs: config.jobs.visibilityTimeoutMs,
        };
  const child = supervisedChild(env);
  const read = child === undefined ? base : { ...base, child };
  const worker = fromEnv === undefined ? read : { ...read, queues: fromEnv, exact: true };
  if (env['ROLE'] !== 'worker') return worker;
  const poolDerived = child === undefined && poolMaxFromEnv(env).max === undefined;
  return { ...worker, sizedSlots: servedSlots(worker), poolDerived };
}

/**
 * The queues a worker serves: the configured ones, then every queue a registered job is enqueued
 * on. The union and not the list, decided 2026-09-23: an app configured `['<app>-default']` (what
 * `x new` wrote until 31.0.0) while a `job()` naming no queue lands on `default`, so the list alone
 * would leave every such job queued for ever — the silent direction. `exact` (a Deployment that
 * set `WORKER_QUEUES`) is the list alone: that operator split the queues across Deployments on
 * purpose, and widening one to the rest is what made their grace periods mean nothing (#673).
 * `undefined` when nothing is served, which is `jobWorker`'s own `['default']`.
 */
export function workerQueuesFor(
  configured: readonly string[],
  registered: readonly string[],
  exact = false,
): readonly string[] | undefined {
  const served = [...new Set(exact ? configured : [...configured, ...registered])];
  return served.length === 0 ? undefined : served;
}

/**
 * A `WORKER_QUEUES` entry no registered job and no `jobs.queues` entry names. The worker would
 * claim a queue nothing is enqueued on and leave the real ones waiting while its pod stays Ready —
 * a 15-minute outage behind a healthy roll (`banks-*`, never expanded, 2026-10-27). Refused at
 * boot instead, so the new pods crash and a rolling update stalls on the old ones.
 */
export class WorkerQueueUnknownError extends UltimateError {
  constructor(input: {
    unknown: readonly string[];
    known: readonly string[];
    named: readonly string[];
  }) {
    const patterns = input.unknown.filter((queue) => /[*?[\]{}]/.test(queue));
    // A pattern's fix is its expansion over the known queues: the list the author meant to write.
    const meant = input.named.flatMap((queue) =>
      patterns.includes(queue)
        ? input.known.filter((name) => new Bun.Glob(queue).match(name))
        : input.unknown.includes(queue)
          ? []
          : [queue],
    );
    const list = [...new Set(meant)].join(',');
    // Every name through `renderCauseValue`: an env value can carry a newline, and a cause is one line.
    const names = (queues: readonly string[]) => queues.map((q) => renderCauseValue(q)).join(', ');
    const pattern =
      patterns.length === 0
        ? ''
        : ` — WORKER_QUEUES is never expanded, so ${names(patterns)} is a literal queue name`;
    super({
      code: 'X_WORKER_QUEUE_UNKNOWN',
      cause: `${WORKER_QUEUES_ENV} names ${names(input.unknown)}, which no registered job is enqueued on and jobs.queues does not list${pattern}; the queues this app knows are ${input.known.length === 0 ? 'none' : names(input.known)}`,
      // The prose after `#`, so the line pasted into a shell sets the variable and runs nothing.
      fix: `WORKER_QUEUES=${renderFixShellArg(list === '' ? undefined : list, '<queue>,<queue>')}   # on this Deployment; or add the queue to jobs.queues in app.config.ts when jobs reach it by enqueue({ queue }) alone`,
      meta: { key: WORKER_QUEUES_ENV, unknown: input.unknown, known: input.known },
    });
  }
}

/**
 * An exact worker's entries, held to what the app knows: `jobs.queues` plus every registered
 * job's queue — the union an unset `WORKER_QUEUES` would serve. Thrown, never logged: an info line
 * is what let the worker run claiming nothing (2026-10-27).
 */
function refuseUnknownQueues(
  named: readonly string[],
  configured: readonly string[],
  registered: readonly string[],
): void {
  const known = [...new Set([...configured, ...registered])].sort();
  const unknown = named.filter((queue) => !known.includes(queue));
  if (unknown.length > 0) throw new WorkerQueueUnknownError({ unknown, known, named });
}

type WorkerConfigOptions = Pick<
  WorkerOptions,
  'queues' | 'concurrency' | 'maxInFlight' | 'visibilityTimeoutMs'
>;

/**
 * The `jobWorker` options the config supplies, read at START so every job the app registered
 * on import is counted — and an exact entry the app does not know is refused there. A key the
 * config leaves unset is omitted, never passed as `undefined`, so the worker's own default applies
 * (`exactOptionalPropertyTypes`).
 */
export function workerOptionsFor(config: WorkerConfig | undefined): WorkerConfigOptions {
  const registered = registeredJobs().map((handle) => handle.queue);
  const exact = config?.exact === true;
  if (exact) refuseUnknownQueues(config?.queues ?? [], config?.configured ?? [], registered);
  const queues = workerQueuesFor(config?.queues ?? [], registered, exact);
  // Unsupervised, passed as written: `jobWorker` reads a table by own key and runs a queue it does
  // not name at core's `JOBS_CONCURRENCY_DEFAULT`. A child gets every served queue named, its share.
  const child = config?.child;
  const { concurrency, maxInFlight } =
    child === undefined
      ? { concurrency: config?.concurrency, maxInFlight: config?.maxInFlight }
      : childWorkerShare({
          queues: queues ?? [DEFAULT_QUEUE],
          concurrency: config?.concurrency,
          maxInFlight: config?.maxInFlight,
          child,
        });
  // Now every job the app registered is counted: a pool the boot sized short for them is said once.
  // The CONTAINER's options and the child apart, so a child's fix names the container's total.
  if (config?.sizedSlots !== undefined) {
    const served = { queues, concurrency: config.concurrency, maxInFlight: config.maxInFlight };
    if (config.poolDerived === true) growWorkerPool(served, config.sizedSlots);
    else recheckWorkerPool(served, config.sizedSlots, installedPoolMax(), undefined, child);
  }
  return {
    ...(queues === undefined ? {} : { queues }),
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(maxInFlight === undefined ? {} : { maxInFlight }),
    ...(config?.visibilityTimeoutMs === undefined
      ? {}
      : { visibilityTimeoutMs: config.visibilityTimeoutMs }),
  };
}
