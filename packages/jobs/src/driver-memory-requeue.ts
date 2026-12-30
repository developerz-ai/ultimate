// The memory driver's requeue: `SQL_JOB_REQUEUE`'s write, over a step store that may take its time.
// Split from `driver-memory.ts` at its size ceiling.

import type { JobRecord } from './driver';
import { REQUEUEABLE_STATES } from './driver';
import { UNWINDING_STEP } from './errors-saga';
import { droppedOnRequeue } from './requeue-steps';
import type { StepStore } from './steps-store';

export interface MemoryRequeueSeams {
  readonly jobs: Map<string, JobRecord>;
  readonly steps: Pick<StepStore, 'list' | 'del' | 'put'>;
  readonly now: () => number;
  readonly liveHolder: (record: JobRecord) => JobRecord | undefined;
  readonly settle: (id: string, patch: Partial<JobRecord>) => void;
  /** The run goes forward again: its cancel no longer stands (`MemoryEnqueue.resumed`). */
  readonly resumed: (id: string) => void;
  /** Its old run's `onSettled` debt and its expiry go with it. */
  readonly forget: (id: string) => void;
}

export interface MemoryRequeue {
  /**
   * Due now, attempts over, and the steps a retry may not replay dropped. `false`, and nothing moved,
   * when the row or its key was taken while its steps were read.
   */
  requeue(record: JobRecord, fromStep?: string): Promise<boolean>;
  /** Moved, and its records not all gone yet: no claim takes it, as none reads an open transaction. */
  moving(id: string): boolean;
}

export function memoryRequeue(seams: MemoryRequeueSeams): MemoryRequeue {
  const { jobs, steps } = seams;
  const underWay = new Set<string>();
  return {
    moving: (id) => underWay.has(id),
    async requeue(record, fromStep) {
      const { id, runId } = record;
      const recorded = await steps.list(runId);
      // One turn from here to the move: of two retries at once the second finds the row moved. Every write
      // makes a record of its own, so this one is the row its steps were listed for.
      if (jobs.get(id) !== record || !REQUEUEABLE_STATES.has(record.state)) return false;
      if (seams.liveHolder(record) !== undefined) return false;
      const cancelled = record.state === 'cancelled';
      const dropped = new Set(droppedOnRequeue(recorded, { fromStep, cancelled }));
      seams.settle(id, { state: 'ready', attempt: 0, runAt: seams.now() });
      const moved = jobs.get(id);
      underWay.add(id);
      try {
        const gone = await Promise.allSettled([...dropped].map((name) => steps.del(runId, name)));
        const refused = gone.find((one) => one.status === 'rejected');
        if (refused !== undefined) {
          // Not every record went, so none does, and only then is the row where it was: as a statement
          // rolls back. All have been answered by now, or one still on its way took a record put back.
          const back = recorded.filter((step) => dropped.has(step.name));
          await Promise.allSettled(back.map((step) => steps.put(step)));
          if (jobs.get(id) === moved) jobs.set(id, record);
          throw refused.reason;
        }
      } finally {
        underWay.delete(id);
      }
      if (dropped.has(UNWINDING_STEP)) seams.resumed(id);
      seams.forget(id);
      return true;
    },
  };
}
