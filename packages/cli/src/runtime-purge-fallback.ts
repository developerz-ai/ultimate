// The retention sweep for a deployment whose hourly `x.purge` job nobody runs: no worker to claim it,
// or no scheduler to enqueue it. Every role's process asks the fleet's lease a few times an hour,
// and the ONE granted it sweeps the same targets the job would, in process.
//
// The lease is both halves of "once": held for the whole hour and never given back early, it is the
// leader and the record that this hour is done. A finished job pass holds it too (`runtime-purge.ts`),
// so where the job works no other process sweeps, and what each pays is one refused acquire.

import type { Clock, Random, Role } from '@ultimat3/core';
import { failureFields, logger, outageLog, systemClock } from '@ultimat3/core';
import type { LeaseStore } from '@ultimat3/jobs';
import { SWEEP_LEASE_KEY, sweepInstalled } from './runtime-purge';

/** One pass an hour for the fleet, the job's own cadence. */
export const SWEEP_EVERY_MS = 60 * 60_000;
/** How often a process asks. Four an hour, so an hour whose holder died is taken up soon after. */
export const SWEEP_ASK_MS = 15 * 60_000;
/**
 * The first ask, plus up to as much again of jitter: a minute into the life of the process, because
 * an app deployed every ten minutes has no process that lives to a later one.
 */
export const SWEEP_FIRST_ASK_MS = 60_000;

export interface RetentionFallbackOptions {
  readonly roles: readonly Role[];
  /** The queue's own lease store. A driver without one is swept by every process, which is safe. */
  readonly leases: LeaseStore | undefined;
  readonly clock?: Clock | undefined;
  /** Seams: a test fires the timer itself. */
  readonly schedule?: ((ms: number, run: () => void) => () => void) | undefined;
  readonly random?: Random | undefined;
}

/** Never what keeps a process alive: its servers and its hold are. */
function unrefTimer(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

/**
 * Start asking; the answer stops it and waits out the pass in flight, so the pool is never closed
 * under a delete. `null` when this process holds both halves of the job path and needs no fallback.
 */
export function startRetentionFallback(
  options: RetentionFallbackOptions,
): (() => Promise<void>) | null {
  const { roles, leases } = options;
  if (roles.includes('worker') && roles.includes('scheduler')) return null;
  const clock = options.clock ?? systemClock;
  const schedule = options.schedule ?? unrefTimer;
  const random = options.random ?? Math.random;
  const outage = outageLog({ event: 'retention.sweep_unasked', level: 'warn' });
  const holder = `sweep:${crypto.randomUUID()}`;
  let stopped = false;
  let pass: Promise<void> = Promise.resolve();
  let cancel: () => void = () => undefined;

  const ask = async (): Promise<void> => {
    try {
      const lease = await leases?.acquire(SWEEP_LEASE_KEY, 1, SWEEP_EVERY_MS, holder);
      outage.recovered();
      if (leases !== undefined && lease === undefined) return;
      const whole = await sweep(clock.now().getTime(), () => stopped);
      // Cut short by a stop: the hour goes back, so the pod that replaces this one sweeps the rest.
      if (!whole && lease !== undefined) await leases?.release(lease);
    } catch (error) {
      outage.failed(failureFields(error));
    }
  };
  const next = (ms: number): void => {
    cancel = schedule(ms, () => {
      pass = ask().finally(() => {
        if (!stopped) next(SWEEP_ASK_MS);
      });
    });
  };
  next(SWEEP_FIRST_ASK_MS + Math.floor(random() * SWEEP_FIRST_ASK_MS));

  return async () => {
    stopped = true;
    cancel();
    await pass;
  };
}

/**
 * One pass, each table on its own: no worker retries this one, so a failure costs its table only.
 * `false` when a stop cut it short.
 */
async function sweep(nowMs: number, stopped: () => boolean): Promise<boolean> {
  let removed = 0;
  let tables = 0;
  for (const target of sweepInstalled()) {
    if (stopped()) return false;
    try {
      removed += await target.purgeExpired(nowMs);
      tables += 1;
    } catch (error) {
      logger.warn('retention.sweep_failed', { table: target.name, ...failureFields(error) });
    }
  }
  // The job's own line: what an operator sizes the windows by, whoever swept.
  if (removed > 0) logger.info('jobs.purge.swept', { removed, tables });
  return true;
}
