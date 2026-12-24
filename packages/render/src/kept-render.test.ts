// The limit of a render that is kept: never the visitor's signal, and never less than their budget.

import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { ctxOf, runWithContext, useContext } from '@ultimat3/core';
import { renderKept } from './kept-render';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const FLOOR_MS = 30_000;
const never = () => new Promise<string>(() => undefined);

/** A render started in a request with `budgetMs` left, or none; `ended` says how it went. */
function started(render: () => Promise<string>, budgetMs?: number) {
  const visitor = new AbortController();
  const deadlineAt = budgetMs === undefined ? undefined : Date.now() + budgetMs;
  const state = { ended: 'running', visitor };
  void runWithContext(ctxOf({ signal: visitor.signal, deadlineAt }), () =>
    renderKept('/news', render, FLOOR_MS),
  ).then(
    (page) => (state.ended = page),
    (error: { code?: string }) => (state.ended = String(error.code)),
  );
  return state;
}
const turn = async (ms: number): Promise<void> => {
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

test('a visitor who leaves does not abort it, and it sees a deadline of its own', async () => {
  let seen: { aborted: boolean; budget: number } | undefined;
  const gate = Promise.withResolvers<void>();
  const run = started(async () => {
    const ctx = useContext();
    await gate.promise;
    seen = { aborted: ctx.signal.aborted, budget: (ctx.deadlineAt ?? 0) - Date.now() };
    return 'page';
  }, 1_000);
  run.visitor.abort();
  gate.resolve();
  await turn(0);
  expect(run.ended).toBe('page');
  expect(seen).toEqual({ aborted: false, budget: FLOOR_MS });
});

test.each([
  ['the floor, for a request with less', 1_000, FLOOR_MS],
  ["the request's own, for one with more", 120_000, 120_000],
])('one that hangs ends at %s', async (_what, budgetMs, limitMs) => {
  const run = started(never, budgetMs);
  await turn(limitMs - 1);
  expect(run.ended).toBe('running');
  await turn(1);
  expect(run.ended).toBe('X_TIMEOUT');
});

test('what a load makes of the read its limit cancelled is no page', async () => {
  const run = started(async () => {
    const { signal } = useContext();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    return 'no articles yet';
  }, 1_000);
  await turn(FLOOR_MS);
  expect(run.ended).toBe('X_TIMEOUT');
});

test('nor does a visitor who leaves abort one with no deadline', async () => {
  const gate = Promise.withResolvers<void>();
  let aborted: boolean | undefined;
  const run = started(async () => {
    const { signal } = useContext();
    await gate.promise;
    aborted = signal.aborted;
    return 'page';
  });
  run.visitor.abort();
  gate.resolve();
  await turn(0);
  expect([run.ended, aborted]).toEqual(['page', false]);
});

test('an app that gives its requests no deadline gives this none', async () => {
  const run = started(never);
  await turn(10 * FLOOR_MS);
  expect(run.ended).toBe('running');
});
