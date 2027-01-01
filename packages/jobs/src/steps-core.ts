// What one runner's step kinds share: the hydrated view, the fenced write, the name claim and the
// unwind check. `steps.ts` builds it; `steps-wait.ts` and `steps-unwind.ts` read it. Internal —
// never re-exported: a body sees `StepApi`, and `executeJob` sees `StepRunner`.

import type { EventLookup } from './steps-api';
import type { StepRecord } from './steps-store';
import type { StepSuspension } from './steps-suspension';

export interface RunnerCore {
  readonly runId: string;
  readonly jobName: string;
  readonly events: EventLookup | undefined;
  /** The backstop a waiting step parks for between polls. */
  readonly pollMs: number;
  /** Claims a body's step name: a reserved one or a second use is refused here. */
  claim(name: string): void;
  load(name: string): Promise<StepRecord | undefined>;
  /** As the store has it now, where `load` answers what this attempt knows. */
  stored(name: string): Promise<StepRecord | undefined>;
  /** EVERY write, fenced and refused once the attempt is cancelled. */
  put(record: StepRecord): Promise<void>;
  now(): number;
  /** The `startedAt` of a step that begins now (`StepOrder.starts`). */
  starts(): number;
  replayed(name: string): void;
  /** This wait is on the record, and its step still at work (`StepsInFlight.parking`). */
  parking(park: StepSuspension): () => void;
  /** What a stored answer still has to pass, its place among the others taken meanwhile. */
  judged<T>(name: string, verdict: () => Promise<T>): Promise<T>;
  /**
   * Throws `UnwindReached` when the run is unwinding. Every step calls it after its replay check
   * and before doing work: in unwind mode the forward path ends at the first incomplete step.
   */
  forwardOnly(name: string): Promise<void>;
}
