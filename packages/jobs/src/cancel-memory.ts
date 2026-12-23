// `cancel-pg.ts` for the memory driver: the same three moves over one map. The row is held before
// its steps are read, because the store answers a read on a later turn and a body may record a step
// in between — the race the Postgres statements are split for.

import type { JobRecord } from './driver';
import { LIVE_STATES } from './driver';
import { UNWINDING_STEP } from './errors-saga';
import { CANCELLED_UNWIND, owedUndos, unwindingRecord } from './steps-owed';
import type { StepRecord, StepStore } from './steps-store';

export interface MemoryCancelSeams {
  readonly row: (id: string) => JobRecord | undefined;
  /** Patch the row and release its claim — the driver's own settle. */
  readonly settle: (id: string, patch: Partial<JobRecord>) => void;
  readonly steps: StepStore;
  readonly now: () => number;
  /** The run undoes itself, and is told of this cancel: `cancelUndo`'s and `cancelAgain`'s `dropped`. */
  readonly stopping: (id: string) => void;
  /** The row ended `cancelled`: `cancelEnd`'s `startNextRun`. */
  readonly ended: (id: string) => void;
}

const WAITING: ReadonlySet<string> = new Set(['ready', 'delayed', 'suspended']);

const isUnwinding = (steps: readonly StepRecord[]): boolean =>
  steps.some((step) => step.name === UNWINDING_STEP);

/** One pass over the row; `again` when a claim took it between the read and the write. */
async function pass(
  { row, settle, steps, now, stopping, ended }: MemoryCancelSeams,
  id: string,
  reason: string | undefined,
): Promise<JobRecord | 'again' | undefined> {
  const found = row(id);
  if (found === undefined || !LIVE_STATES.has(found.state)) return undefined;
  const held = found.state === 'running';
  if (held) {
    const before = await steps.list(found.runId);
    const still = row(id);
    if (still?.state !== 'running' || still.claim !== found.claim) return 'again';
    if (isUnwinding(before) && owedUndos(before).length > 0) {
      stopping(id);
      return undefined;
    }
    // `greatest(visible_at, now())`: not due before the worker has been told to stop.
    settle(id, { state: 'ready', runAt: Math.max(found.visibleAt ?? 0, now()) });
  }
  const recorded = await steps.list(found.runId);
  if (!WAITING.has(row(id)?.state ?? '')) return 'again';
  const failed = reason === undefined ? {} : { lastError: reason };
  if (owedUndos(recorded).length === 0) {
    settle(id, { state: 'cancelled', ...failed });
    ended(id);
    return row(id);
  }
  if (isUnwinding(recorded)) {
    stopping(id);
    return undefined;
  }
  const mark = { error: reason ?? CANCELLED_UNWIND, cancelled: true } as const;
  // The mark first: a claim that takes the row in between hands its body a run already turned round.
  await steps.put(unwindingRecord(found.runId, now(), mark));
  if (WAITING.has(row(id)?.state ?? '')) {
    settle(id, { state: 'ready', ...(held ? {} : { runAt: now() }), ...failed });
  }
  stopping(id);
  return row(id);
}

/** `pgCancel`: asked again for a row claimed in between, and never answered as if it were stopping. */
export async function memoryCancel(
  seams: MemoryCancelSeams,
  id: string,
  reason: string | undefined,
): Promise<JobRecord | undefined> {
  for (let tries = 0; tries < 3; tries += 1) {
    const answer = await pass(seams, id, reason);
    if (answer !== 'again') return answer;
  }
  return undefined;
}
