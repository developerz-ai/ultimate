// The limit of a render that is kept: never the visitor's signal, and never less than their budget.

import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { ctxOf, runWithContext, useContext } from '@ultimat3/core';
import { MAX_UNWATCHED_RENDERS, ranOutOfTime, renderKept, waitingVisitor } from './kept-render';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const FLOOR_MS = 30_000;
const never = () => new Promise<string>(() => undefined);

/** A render started in a request with `budgetMs` left, or none; `ended` says how it went. */
function started(render: () => Promise<string>, budgetMs?: number, page = '/news') {
  const visitor = new AbortController();
  const deadlineAt = budgetMs === undefined ? undefined : Date.now() + budgetMs;
  const state = { ended: 'running', visitor };
  void runWithContext(ctxOf({ signal: visitor.signal, deadlineAt }), () =>
    renderKept(page, render, FLOOR_MS),
  ).then(
    (made) => (state.ended = made),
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

// What a page's next render may share is decided by it, so an app that allows its requests more than the
// floor must not hide the pages that hang.
test('one past the floor has run out of its time, whatever longer it may have, until it ends well', async () => {
  const gate = Promise.withResolvers<string>();
  const run = started(() => gate.promise, 120_000, '/slow');
  await turn(FLOOR_MS - 1);
  expect(ranOutOfTime('/slow')).toBe(false);
  await turn(1);
  expect([ranOutOfTime('/slow'), run.ended]).toEqual([true, 'running']);
  gate.resolve('page');
  await turn(0);
  expect([ranOutOfTime('/slow'), run.ended]).toEqual([false, 'page']);
});

/** `count` renders whose one visitor leaves at once, each held open until `finish`. */
function unwatched(count: number) {
  const gate = Promise.withResolvers<string>();
  const runs = Array.from({ length: count }, () => {
    const visitor = new AbortController();
    const state = { ended: 'running', aborted: false, visitor };
    void runWithContext(ctxOf({ signal: visitor.signal, deadlineAt: Date.now() + 1_000 }), () =>
      renderKept(
        '/news',
        () => {
          useContext().signal.addEventListener('abort', () => (state.aborted = true));
          return gate.promise;
        },
        FLOOR_MS,
        waitingVisitor().context,
      ),
    ).then(
      (page) => (state.ended = page),
      (error: { code?: string }) => (state.ended = String(error.code)),
    );
    return state;
  });
  return { runs, finish: () => gate.resolve('page') };
}

describe('renders every visitor has left', () => {
  test('a few run on, and the one past them is cancelled', async () => {
    const { runs, finish } = unwatched(MAX_UNWATCHED_RENDERS + 1);
    await turn(0);
    for (const run of runs) run.visitor.abort();
    await turn(0);
    const last = runs.at(-1);
    expect(last).toMatchObject({ ended: 'X_ABORTED', aborted: true });
    expect(runs.slice(0, -1).map((run) => run.ended)).toEqual(
      Array.from({ length: MAX_UNWATCHED_RENDERS }, () => 'running'),
    );
    finish();
    await turn(0);
    expect(runs.slice(0, -1).every((run) => run.ended === 'page' && !run.aborted)).toBe(true);
  });

  test('one that ends, or runs into its limit, gives its place to the next', async () => {
    const first = unwatched(MAX_UNWATCHED_RENDERS);
    await turn(0);
    for (const run of first.runs) run.visitor.abort();
    await turn(FLOOR_MS);
    expect(first.runs.every((run) => run.ended === 'X_TIMEOUT')).toBe(true);
    const second = unwatched(MAX_UNWATCHED_RENDERS);
    await turn(0);
    for (const run of second.runs) run.visitor.abort();
    second.finish();
    await turn(0);
    expect(second.runs.every((run) => run.ended === 'page')).toBe(true);
  });

  test('one that somebody still waits for is never cancelled', async () => {
    const crowd = unwatched(MAX_UNWATCHED_RENDERS);
    const [leader, joiner] = [new AbortController(), new AbortController()];
    const waiting = [leader.signal, joiner.signal];
    const gate = Promise.withResolvers<string>();
    const page = renderKept('/news', () => gate.promise, FLOOR_MS, waiting).catch(String);
    await turn(0);
    for (const run of crowd.runs) run.visitor.abort();
    leader.abort();
    const late = new AbortController();
    waiting.push(late.signal);
    joiner.abort();
    await turn(0);
    gate.resolve('page');
    expect(await page).toBe('page');
    crowd.finish();
    await turn(0);
  });

  // A page slower than its visitors' patience is left by every one of them. Four dropped requests at
  // a time, each for another page, kept it from ever being finished when the last LEFT gave way.
  test('the youngest gives way, not the one left last', async () => {
    const slow = unwatched(1);
    await turn(500);
    const crowd = unwatched(MAX_UNWATCHED_RENDERS);
    await turn(0);
    for (const run of [...crowd.runs, ...slow.runs]) run.visitor.abort();
    await turn(0);
    expect(slow.runs[0]?.ended).toBe('running');
    expect(crowd.runs.map((run) => run.ended)).toEqual([
      ...Array.from({ length: MAX_UNWATCHED_RENDERS - 1 }, () => 'running'),
      'X_ABORTED',
    ]);
    slow.finish();
    crowd.finish();
    await turn(0);
    expect(slow.runs[0]?.ended).toBe('page');
  });

  test('one that was joined since is not cancelled and holds no place, until it is left again', async () => {
    const crowd = unwatched(MAX_UNWATCHED_RENDERS);
    await turn(0);
    const { context: waiting, merge } = waitingVisitor();
    const [first, second] = [new AbortController(), new AbortController()];
    waiting?.splice(0, 1, first.signal);
    const gate = Promise.withResolvers<string>();
    let ended = 'running';
    void renderKept('/news', () => gate.promise, FLOOR_MS, waiting).then(
      (page) => (ended = page),
      (error: { code?: string }) => (ended = String(error.code)),
    );
    await turn(0);
    first.abort();
    merge(waiting, [second.signal]);
    // The youngest of all, and four more are left: they all run on, and so does it.
    for (const run of crowd.runs) run.visitor.abort();
    await turn(0);
    expect([ended, ...crowd.runs.map((run) => run.ended)]).toEqual(
      Array.from({ length: MAX_UNWATCHED_RENDERS + 1 }, () => 'running'),
    );
    second.abort();
    await turn(0);
    expect(ended).toBe('X_ABORTED');
    crowd.finish();
    await turn(0);
    expect(crowd.runs.every((run) => run.ended === 'page')).toBe(true);
  });

  test('one nobody waits for any more when it would start never starts', async () => {
    const crowd = unwatched(MAX_UNWATCHED_RENDERS);
    await turn(0);
    for (const run of crowd.runs) run.visitor.abort();
    let rendered = false;
    const page = renderKept('/news', () => (rendered = true), FLOOR_MS, [AbortSignal.abort()]);
    expect(await page.catch((error: { code?: string }) => error.code)).toBe('X_ABORTED');
    expect(rendered).toBe(false);
    crowd.finish();
    await turn(0);
  });
});
