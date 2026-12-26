// `currentStep()` names the step whose body is running, across its awaits, and nothing outside one:
// what a crash proof reads to say a call out was made INSIDE a step, not between two of them. And
// whether an attempt's own limiter let its body in, where every doubt reads as started.

import { describe, expect, spyOn, test } from 'bun:test';
import {
  asStep,
  awaitBody,
  currentStep,
  holdingForSteps,
  inJobRun,
  keptFromBody,
} from './step-scope';
import { stepRunner } from './steps';
import { memoryStepStore } from './steps-memory';
import { loopTurn } from './watched-wait';

// A foreign failure handed to the subject: test input, never its verdict.
const REFUSED = new TypeError('the provider refused');

test('a body reads its own step across an await; the run outside a step reads none', async () => {
  const runner = stepRunner({ runId: 'run-scope', jobName: 'scoped', store: memoryStepStore() });
  const seen: (string | undefined)[] = [currentStep()];
  await runner.step.run('charge', async () => {
    await Promise.resolve();
    seen.push(currentStep());
    return 1;
  });
  seen.push(currentStep());
  await runner.step
    .run('mail', async () => {
      await Promise.resolve();
      seen.push(currentStep());
      return Promise.reject(REFUSED);
    })
    .catch(() => undefined);
  expect(seen).toEqual([undefined, 'charge', undefined, 'mail']);
});

const attempt = () => new AbortController().signal;

describe('keptFromBody', () => {
  test('from the first ask until the body is let in, and never with no limiter', () => {
    const end = attempt();
    expect(keptFromBody(end, 'charge', 'run-1')).toBe(false);
    const entered = inJobRun(end, () => awaitBody('charge', 'run-1'));
    expect(keptFromBody(end, 'charge', 'run-1')).toBe(true);
    entered();
    expect(keptFromBody(end, 'charge', 'run-1')).toBe(false);
  });

  test("another job's handle, run by a body with no limiter, is not this attempt's wait", () => {
    const end = attempt();
    inJobRun(end, () => awaitBody('inner', 'run-1'));
    expect(keptFromBody(end, 'charge', 'run-1')).toBe(false);
  });

  test('a body that runs its own handle again has started', () => {
    const end = attempt();
    inJobRun(end, () => awaitBody('charge', 'run-1')());
    inJobRun(end, () => awaitBody('charge', 'run-1'));
    expect(keptFromBody(end, 'charge', 'run-1')).toBe(false);
  });

  test('the next attempt of the run waits for itself: a late answer to the first lets nobody in', () => {
    const [first, second] = [attempt(), attempt()];
    const late = inJobRun(first, () => awaitBody('charge', 'run-1'));
    inJobRun(second, () => awaitBody('charge', 'run-1'));
    late();
    expect(keptFromBody(second, 'charge', 'run-1')).toBe(true);
  });
});

/** A signal and how many listeners it has now. */
const listenedTo = () => {
  const { signal } = new AbortController();
  const added = spyOn(signal, 'addEventListener');
  const removed = spyOn(signal, 'removeEventListener');
  const listeners = (): number => {
    const gone = new Set<unknown>(removed.mock.calls.map(([, listener]) => listener));
    return added.mock.calls.filter(([, listener]) => !gone.has(listener)).length;
  };
  return { signal, listeners };
};

// A job that polls under a lock for a day, and catches each refusal, kept every one of them until its end.
test('what a failed call held for its steps is forgotten once they have ended', async () => {
  const [end, over] = [listenedTo(), listenedTo()];
  let given = 0;
  const kept: number[] = [];
  await inJobRun(
    end.signal,
    async () => {
      for (let call = 1; call <= 3; call += 1) {
        const sibling = Promise.withResolvers<void>();
        const held = holdingForSteps(
          () => Promise.all([asStep(() => sibling.promise), Promise.reject(REFUSED)]),
          async () => {
            given += 1;
          },
        );
        await expect(held).rejects.toBe(REFUSED);
        kept.push(given, end.listeners(), over.listeners());
        sibling.resolve();
        while (given < call) await loopTurn();
      }
    },
    { over: over.signal },
  );
  expect(kept).toEqual([0, 1, 1, 1, 1, 1, 2, 1, 1]);
  expect([given, end.listeners(), over.listeners()]).toEqual([3, 0, 0]);
});
