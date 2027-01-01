// A step that puts down what it is about to do before it does it, on its own record, and goes on from
// that on every later attempt. For work whose list is asked of the world and may not be asked again: what
// `jobBatch` sends by. Gone with the record, so a retry from this very step starts over.

import type { RunnerCore } from './steps-core';
import type { StepOutput } from './steps-output';
import type { StepFence, StepRecord } from './steps-store';
import type { StepWrites } from './steps-write';

export interface Draft<D> {
  /** What an earlier attempt put down, as JSON leaves it. */
  readonly kept: D | undefined;
  /** Put down before an effect, and again as each has had its answer. */
  keep(draft: D): Promise<void>;
  /**
   * `keep`, by the write that has the effect: `write` is given the record and the claim, `undefined` where
   * the runner has none, and answers whether it put the one under the other. Once per effect, after a `keep`.
   */
  keepWith(
    draft: D,
    write: (step: StepRecord, by: StepFence | undefined) => Promise<boolean>,
  ): Promise<boolean>;
}

/** Its name is the caller's to claim (`StepRunner.claim`). */
export type DraftStep = <D, T>(
  name: string,
  fn: (draft: Draft<D>) => Promise<T>,
) => Promise<StepOutput<T>>;

export function draftStep(
  core: RunnerCore,
  writes: Pick<StepWrites, 'execute' | 'refusal'>,
  unstartable: (name: string) => Error | undefined,
  by?: StepFence,
): DraftStep {
  return async <D, T>(
    name: string,
    fn: (draft: Draft<D>) => Promise<T>,
  ): Promise<StepOutput<T>> => {
    const existing = await core.load(name);
    if (existing?.status === 'completed') {
      core.replayed(name);
      return existing.output as StepOutput<T>;
    }
    await core.forwardOnly(name);
    const why = unstartable(name);
    if (why !== undefined) throw why;
    const began: StepRecord = {
      runId: core.runId,
      name,
      status: 'started',
      startedAt: existing?.startedAt ?? core.starts(),
      attempts: existing?.attempts ?? 0,
    };
    let kept = existing?.output as D | undefined;
    /**
     * An effect is out, and whether the store has it under this step is not known: its answer is still to
     * come, or was lost. The record of a failure would put the draft from before it over the one that is
     * there, and the effect would be had again. So none is written: the step stays `started`, as a crash
     * leaves it, and the error is on the job's own row.
     */
    let unknown = false;
    const draft: Draft<D> = {
      kept,
      keep: async (output) => {
        // First: a write that lost its reply may have landed, and the failure's own goes over it.
        kept = output;
        await core.put({ ...began, output });
      },
      keepWith: async (output, write) => {
        const refused = writes.refusal(name);
        if (refused !== undefined) throw refused;
        unknown = true;
        try {
          const recorded = await write({ ...began, output }, by);
          if (recorded) kept = output;
          unknown = false;
          return recorded;
        } catch (error) {
          // Its answer may be all that was lost: what the store has is what is kept. Where the store does not
          // say, it stays unknown.
          const stored = await core.stored(name).catch(() => undefined);
          if (stored?.output !== undefined) {
            kept = stored.output as D;
            unknown = false;
          }
          throw error;
        }
      },
    };
    // What it did is done: refused for its size, the record of it would be lost and it would not.
    return writes.execute(name, began, () => fn(draft), {
      keeps: () => kept,
      unknown: () => unknown,
      uncapped: true,
    });
  };
}
