// The memory driver's requeue: `SQL_JOB_REQUEUE`'s write. The records go first and the row moves last,
// so nobody ever sees a row that may yet be taken back. Split from `driver-memory.ts` at its size ceiling.

import type { JobRecord } from './driver';
import { UNWINDING_STEP } from './errors-saga';
import { droppedOnRequeue } from './requeue-steps';
import type { StepStore } from './steps-store';

export interface MemoryRequeueSeams {
  readonly jobs: Map<string, JobRecord>;
  readonly steps: Pick<StepStore, 'list' | 'del'>;
  /** The store is an app's own: its `del` may have done nothing yet when the call returns. */
  readonly takesTime: boolean;
  readonly now: () => number;
  readonly liveHolder: (record: JobRecord) => JobRecord | undefined;
  readonly settle: (id: string, patch: Partial<JobRecord>) => void;
  /** The run goes forward again: its cancel no longer stands (`MemoryEnqueue.resumed`). */
  readonly resumed: (id: string) => void;
  /** Its old run's `onSettled` debt and its expiry go with it. */
  readonly forget: (id: string) => void;
}

/**
 * Due now, attempts over, and the steps a retry may not replay dropped. `false`, and the row not moved,
 * when it is gone, a live job holds its key, or another retry of it is under way.
 */
export type MemoryRequeue = (record: JobRecord, fromStep?: string) => Promise<boolean>;

export function memoryRequeue(seams: MemoryRequeueSeams): MemoryRequeue {
  const { jobs, steps } = seams;
  // Of two at once, the slower would delete what the run has recorded since the other moved it.
  const underWay = new Set<string>();
  return async (record, fromStep) => {
    const { id, runId } = record;
    const free = (): boolean => jobs.get(id) === record && seams.liveHolder(record) === undefined;
    if (underWay.has(id)) return false;
    underWay.add(id);
    try {
      const recorded = await steps.list(runId);
      // One turn from here to the end over the driver's own store, whose `del` is done when it returns.
      if (!free()) return false;
      const cancelled = record.state === 'cancelled';
      const dropped = droppedOnRequeue(recorded, { fromStep, cancelled });
      for (const name of dropped) {
        const gone = steps.del(runId, name);
        if (seams.takesTime) await gone;
      }
      if (!free()) return false;
      seams.settle(id, { state: 'ready', attempt: 0, runAt: seams.now() });
      if (dropped.includes(UNWINDING_STEP)) seams.resumed(id);
      seams.forget(id);
      return true;
    } finally {
      underWay.delete(id);
    }
  };
}
