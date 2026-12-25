// A change waits until a read would hold it, in order, and never for ever: a database the test moves
// by hand, on a clock and timers it steps.

import { describe, expect, test } from 'bun:test';
import type { SeenCommits } from '@ultimat3/query';
import { type ChangeEvent, formatLsn } from './changefeed';
import { COMMIT_HOLD_MS, CommitDoor } from './commit-door';
import { microtasks } from './turns-fixture';

const change = (txid: string, table = 'orders'): ChangeEvent => ({
  table,
  op: 'insert',
  before: null,
  after: { id: txid },
  lsn: formatLsn(Number(txid) || 1),
  txid,
  orgId: null,
  at: 1_000,
  write: null,
});

/** A database, its node's clock, and a door between them. */
function world(options: { reader?: boolean; read?: (table: string) => boolean } = {}) {
  const committed = new Set<string>();
  let now = 0;
  let timers: { readonly at: number; readonly run: () => void }[] = [];
  let questions = 0;
  let answers: (() => Promise<SeenCommits>) | undefined;
  const passed: string[] = [];
  const late: string[][] = [];
  const said: string[] = [];
  const door = new CommitDoor({
    reader: () => {
      if (options.reader === false) return undefined;
      return async () => {
        questions += 1;
        if (answers !== undefined) return await answers();
        const then = new Set(committed);
        return (txid) => then.has(txid);
      };
    },
    read: options.read ?? (() => true),
    pass: async ({ txid }) => {
      passed.push(txid);
      return 1;
    },
    late: (tables) => late.push([...tables].sort()),
    failures: { failed: () => said.push('failed'), passed: () => said.push('passed') },
    schedule: (run, ms) => {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return () => {
        timers = timers.filter((held) => held !== timer);
      };
    },
    now: () => now,
  });
  /** Time goes on by `ms`, one timer after the other. */
  const step = async (ms: number): Promise<void> => {
    const end = now + ms;
    await microtasks();
    for (;;) {
      const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      timers = timers.filter((held) => held !== next);
      now = Math.max(now, next.at);
      next.run();
      await microtasks();
    }
    now = end;
  };
  return {
    door,
    step,
    commit: (...txids: string[]) => {
      for (const txid of txids) committed.add(txid);
    },
    answerWith: (next: (() => Promise<SeenCommits>) | undefined) => {
      answers = next;
    },
    passed,
    late,
    said,
    questions: () => questions,
    armed: () => timers.length,
  };
}

describe('a change at the door', () => {
  test('goes through when a read would hold its commit, and not before', async () => {
    const { door, step, commit, passed } = world();
    const frames = door.arrive(change('7'));
    await step(20);
    expect(passed).toEqual([]);
    commit('7');
    await step(40);
    expect(passed).toEqual(['7']);
    expect(await frames).toBe(1);
  });

  test('holds back those behind it: they go through in the order they came', async () => {
    const { door, step, commit, passed } = world();
    for (const txid of ['7', '8', '9']) void door.arrive(change(txid));
    commit('8', '9');
    await step(100);
    expect(passed).toEqual([]);
    commit('7');
    await step(200);
    expect(passed).toEqual(['7', '8', '9']);
  });

  test('is one question for all that wait, and none for one already answered for', async () => {
    const { door, step, commit, passed, questions, armed } = world();
    commit('7', '8', '9');
    for (const txid of ['7', '8', '9']) void door.arrive(change(txid));
    await step(0);
    expect(passed).toEqual(['7', '8', '9']);
    expect(questions()).toBe(1);
    // The other rows of a transaction that was seen.
    void door.arrive(change('9'));
    expect(passed).toHaveLength(4);
    expect(questions()).toBe(1);
    // And nothing is left running behind a door nobody stands at.
    expect(armed()).toBe(0);
  });

  test('is not asked about where nobody can say, or where the write was over before', async () => {
    const nobody = world({ reader: false });
    void nobody.door.arrive(change('7'));
    expect(nobody.passed).toEqual(['7']);
    const over = world();
    void over.door.arrive(change(''));
    expect(over.passed).toEqual(['']);
    expect(over.questions()).toBe(0);
  });

  test('one no window reads is asked about later, with those that came after it', async () => {
    const { door, step, commit, passed, questions } = world({ read: (at) => at === 'orders' });
    for (let txid = 1; txid <= 40; txid += 1) {
      commit(String(txid));
      void door.arrive(change(String(txid), 'log'));
      await step(1);
    }
    expect(questions()).toBeLessThanOrEqual(1);
    commit('41');
    void door.arrive(change('41'));
    await step(0);
    expect(passed).toHaveLength(41);
  });
});

describe('a commit that is not seen in time', () => {
  test('lets its change and those behind it on, and is told of when it is seen', async () => {
    const { door, step, commit, passed, late, armed } = world();
    commit('8');
    void door.arrive(change('7'));
    await step(10);
    void door.arrive(change('8', 'notes'));
    await step(COMMIT_HOLD_MS);
    expect(passed).toEqual(['7', '8']);
    expect(late).toEqual([]);
    commit('7');
    await step(COMMIT_HOLD_MS);
    // The table of the late one alone: the other was held back, and seen.
    expect(late).toEqual([['orders']]);
    expect(armed()).toBe(0);
  });

  test('is waited for while the database does not answer, with one question out', async () => {
    const { door, step, commit, answerWith, passed, late, questions, said } = world();
    answerWith(() => new Promise<never>(() => undefined));
    void door.arrive(change('7'));
    await step(COMMIT_HOLD_MS * 3);
    expect(passed).toEqual(['7']);
    expect(questions()).toBe(1);
    commit('7');
    answerWith(undefined);
    await step(COMMIT_HOLD_MS * 4);
    expect(late).toEqual([['orders']]);
    expect(said).toEqual([]);
  });

  test('a database that refuses is asked again, and said once until it answers', async () => {
    const { door, step, commit, answerWith, passed, said } = world();
    answerWith(() => Promise.reject(new TypeError('no connection')));
    void door.arrive(change('7'));
    await step(300);
    expect(said).toEqual(['failed']);
    commit('7');
    answerWith(undefined);
    await step(300);
    expect(passed).toEqual(['7']);
    expect(said).toEqual(['failed', 'passed']);
  });
});
