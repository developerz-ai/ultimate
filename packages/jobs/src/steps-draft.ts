// A step that puts down what it is about to do before it does it, on its own record, and goes on from
// that on every later attempt. For work whose list is asked of the world and may not be asked again: what
// `jobBatch` sends by. Gone with the record, so a retry from this very step starts over.

import type { RunnerCore } from './steps-core';
import type { StepOutput } from './steps-output';
import type { StepRecord } from './steps-store';
import type { StepWrites } from './steps-write';

export interface Draft<D> {
  /** What an earlier attempt put down, as JSON leaves it. */
  readonly kept: D | undefined;
  /** Put down before an effect, and again as each has had its answer. */
  keep(draft: D): Promise<void>;
}

/** Its name is the caller's to claim (`StepRunner.claim`). */
export type DraftStep = <D, T>(
  name: string,
  fn: (draft: Draft<D>) => Promise<T>,
) => Promise<StepOutput<T>>;

export function draftStep(
  core: RunnerCore,
  writes: Pick<StepWrites, 'execute'>,
  unstartable: (name: string) => Error | undefined,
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
      startedAt: existing?.startedAt ?? core.now(),
      attempts: existing?.attempts ?? 0,
    };
    let kept = existing?.output as D | undefined;
    const draft: Draft<D> = {
      kept,
      keep: async (output) => {
        // First: a write that lost its reply may have landed, and the failure's own goes over it.
        kept = output;
        await core.put({ ...began, output });
      },
    };
    return writes.execute(name, began, () => fn(draft), { keeps: () => kept });
  };
}
