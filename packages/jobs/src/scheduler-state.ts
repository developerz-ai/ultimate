// The scheduler's durable seam: the watermark it decides "missed" against, and the ONE operation
// that moves it together with the jobs an occurrence queues. Apart from `scheduler.ts` because
// that file is the dispatch round and the drain; this is the contract a store implements
// (`scheduler-pg.ts` in production, the memory one here).

import type { EnqueueRequest, EnqueueResult, JobDriver } from './driver';

/** One occurrence of one task, and every job it queues. */
export interface ScheduledFire {
  readonly task: string;
  readonly occurrenceMs: number;
  /**
   * Where the watermark LANDS, when that is past the occurrence: `run-once` runs the earliest
   * missed occurrence and drops the rest, and dropping is moving the watermark past them — in the
   * same write, or a crash between the two fires a second "one catch-up". The fence is still the
   * occurrence. Omitted, the watermark lands on the occurrence.
   */
  readonly watermarkMs?: number;
  readonly jobs: readonly EnqueueRequest[];
}

export interface SchedulerState {
  /** Epoch ms of the last occurrence this task was dispatched for. */
  lastFiredAt(taskName: string): Promise<number | undefined>;
  /**
   * Every named task's watermark in ONE read; a task never armed is absent. What a round asks
   * when it knows nothing yet — a leader newly elected, a scheduler just booted — where it was a
   * `lastFiredAt` per task: 43 sequential scans of a one-page table per cold round. Optional so a
   * store written before it still type-checks; `readWatermarks` asks such a store per task.
   */
  watermarks?(taskNames: readonly string[]): Promise<ReadonlyMap<string, number>>;
  /** Move the watermark WITHOUT firing: arming a task first seen, or dropping missed occurrences. */
  markFired(taskName: string, occurrenceMs: number): Promise<void>;
  /**
   * Queue every job of one occurrence and move the watermark onto it — both, or neither. One
   * result per job, in order. `undefined` when the watermark is already at or past this
   * occurrence: another dispatcher fired it, and nothing is queued.
   *
   * Where the two are not one write (`fireThroughDriver`), an occurrence cut between them is fired
   * again, and each job then has to be known by an id of its own: the occurrence-scoped idempotency
   * key absorbs a second enqueue only while the first job is still LIVE.
   */
  fire(driver: JobDriver, fire: ScheduledFire): Promise<readonly EnqueueResult[] | undefined>;
}

/**
 * The id of the row one job of one occurrence is queued under, the same whoever fires it and however
 * often: every driver answers an id that names a row, finished or not, `deduped`. The occurrence key
 * alone is given up when the run ends, so an occurrence fired again after that ran again.
 *
 * Of what the row IS — its name, tenant and key — and never its place in the fire: the next build may
 * list other jobs for the occurrence, and a new one in an old one's place would be taken for it, or
 * an old one that moved run again. The order goes beside the id, as `EnqueueRequest.place`.
 */
function fireJobId(fire: ScheduledFire, job: EnqueueRequest): string {
  const row = [fire.task, fire.occurrenceMs, job.name, job.tenantId ?? null, job.idempotencyKey];
  const hash = new Bun.CryptoHasher('sha256').update(JSON.stringify(row)).digest('hex');
  // A UUIDv7 stamped with the occurrence: the pg column is a `uuid`, and ids are read by age.
  const at = Math.max(0, fire.occurrenceMs).toString(16).padStart(12, '0');
  return `${at.slice(0, 8)}-${at.slice(8)}-7${hash.slice(0, 3)}-8${hash.slice(3, 6)}-${hash.slice(6, 18)}`;
}

/**
 * The fire for a store that cannot share a statement with the queue: the watermark is checked,
 * the jobs go through `driver.enqueue`, and the watermark moves last. Not atomic: a process that
 * dies before the mark, or a database that refuses it, leaves the occurrence to be fired again, and
 * `fireJobId` is what makes the second fire add no row the first one did — for as long as the queue
 * remembers a finished row (`RedisJobDriverOptions.doneTtlMs`).
 */
export async function fireThroughDriver(
  state: Pick<SchedulerState, 'lastFiredAt' | 'markFired'>,
  driver: JobDriver,
  fire: ScheduledFire,
): Promise<readonly EnqueueResult[] | undefined> {
  const last = await state.lastFiredAt(fire.task);
  if (last !== undefined && last >= fire.occurrenceMs) return undefined;
  const results: EnqueueResult[] = [];
  for (const [place, job] of fire.jobs.entries()) {
    results.push(await driver.enqueue({ place, ...job, id: job.id ?? fireJobId(fire, job) }));
  }
  await state.markFired(fire.task, fire.watermarkMs ?? fire.occurrenceMs);
  // What an operator reads as "last fired". After the watermark, so a record never names an
  // occurrence a crash would fire again.
  await driver.introspect?.recordTaskFire({ task: fire.task, occurrenceMs: fire.occurrenceMs });
  return results;
}

/** The watermarks of `taskNames`, in one read where the store states one (`watermarks`). */
export async function readWatermarks(
  state: SchedulerState,
  taskNames: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  if (taskNames.length === 0) return new Map();
  if (state.watermarks !== undefined) return state.watermarks(taskNames);
  const found = new Map<string, number>();
  for (const name of taskNames) {
    const last = await state.lastFiredAt(name);
    if (last !== undefined) found.set(name, last);
  }
  return found;
}

export function memorySchedulerState(): SchedulerState {
  const fired = new Map<string, number>();
  const state: SchedulerState = {
    lastFiredAt: (taskName) => Promise.resolve(fired.get(taskName)),
    watermarks: (taskNames) =>
      Promise.resolve(
        new Map(
          taskNames.flatMap((name) => {
            const last = fired.get(name);
            return last === undefined ? [] : [[name, last] as const];
          }),
        ),
      ),
    markFired(taskName, occurrenceMs) {
      // Forward only, as `SQL_SCHEDULER_STATE_MARK`'s `greatest` is: a mark never rewinds.
      fired.set(taskName, Math.max(fired.get(taskName) ?? occurrenceMs, occurrenceMs));
      return Promise.resolve();
    },
    fire: (driver, fire) => fireThroughDriver(state, driver, fire),
  };
  return state;
}
