// A step that asks until it is answered: `ask` is called, and until it answers the run is parked for
// as long as it says and asks again when it wakes. The answer is recorded, so a replay asks nothing.
// What a batch waits by (`job-batch.ts`); `waitForEvent` is the same shape over an event bus.

import type { RunnerCore } from './steps-core';
import { StepSuspension } from './steps-suspension';

/** An answer to keep, as JSON; or the instant to ask again. */
export type Polled<T> = { readonly answer: T } | { readonly againAt: number };

/** Its name is the caller's to claim (`StepRunner.claim`). */
export type PollStep = <T>(name: string, ask: (at: number) => Promise<Polled<T>>) => Promise<T>;

export function pollStep(core: RunnerCore): PollStep {
  return async <T>(name: string, ask: (at: number) => Promise<Polled<T>>): Promise<T> => {
    const existing = await core.load(name);
    if (existing?.status === 'completed') {
      core.replayed(name);
      return existing.output as T;
    }
    await core.forwardOnly(name);
    const at = core.now();
    const polled = await ask(at);
    const record = {
      runId: core.runId,
      name,
      startedAt: existing?.startedAt ?? core.starts(),
      attempts: (existing?.attempts ?? 0) + 1,
    };
    if ('answer' in polled) {
      await core.put({ ...record, status: 'completed', output: polled.answer, completedAt: at });
      return polled.answer;
    }
    const resumeAt = polled.againAt;
    await core.put({ ...record, status: 'waiting', wakeAt: resumeAt });
    throw new StepSuspension({
      ...{ step: name, resumeAt, reason: 'event' },
      begun: existing === undefined,
    });
  };
}
