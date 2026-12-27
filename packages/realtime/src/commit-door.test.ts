// A change waits until a read would hold it, in order, and never for ever: a database the test moves
// by hand, on a clock and timers it steps.

import { afterEach, describe, expect, test } from 'bun:test';
import { recordingClient, setDbClient } from '@ultimat3/db';
import { commitReader, type SeenCommits } from '@ultimat3/query';
import { type ChangeEvent, formatLsn } from './changefeed';
import { COMMIT_HOLD_MS, CommitDoor, MAX_HELD, MISSED_READS_MS } from './commit-door';
import { microtasks } from './turns-fixture';

const change = (txid: string, table = 'orders', body = ''): ChangeEvent => ({
  table,
  op: 'insert',
  before: null,
  after: { id: txid, body },
  lsn: formatLsn(Number(txid) || 1),
  txid,
  orgId: null,
  at: 1_000,
  write: null,
});

afterEach(() => setDbClient(undefined));

/** An answer that shows no commit at all. */
const NONE: SeenCommits = Object.assign(() => false, { over: () => false });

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
        const seen = (txid: string): boolean => then.has(txid);
        return Object.assign(seen, { over: seen });
      };
    },
    read: options.read ?? (() => true),
    pass: async ({ txid }) => {
      passed.push(txid);
      return 1;
    },
    late: (tables) => late.push(tables === null ? ['every table'] : [...tables].sort()),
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

  // The question was asked for each: a held commit had the database asked as often as others wrote.
  test('is asked about less and less while it is held, however many come behind it', async () => {
    const { door, step, commit, passed, questions } = world();
    void door.arrive(change('7'));
    await step(0);
    for (let txid = 8; txid < 408; txid += 1) {
      commit(String(txid));
      void door.arrive(change(String(txid)));
      await step(1);
    }
    expect(questions()).toBeLessThanOrEqual(10);
    expect(passed).toEqual([]);
    commit('7');
    await step(300);
    expect(passed).toHaveLength(401);
  });

  test('one that comes when none waits but late ones is asked about at once', async () => {
    const { door, step, commit, passed } = world();
    void door.arrive(change('7'));
    await step(COMMIT_HOLD_MS * 5);
    commit('8');
    void door.arrive(change('8'));
    await step(0);
    expect(passed).toEqual(['7', '8']);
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

describe('a door told of missed changes', () => {
  const every = ['every table'];

  test('says once for all of them, after the last, that every window may be read again', async () => {
    const at = world();
    at.door.missed();
    await at.step(COMMIT_HOLD_MS - 1);
    at.door.missed();
    await at.step(COMMIT_HOLD_MS - 1);
    expect(at.late).toEqual([]);
    await at.step(1);
    expect(at.late).toEqual([every]);
  });

  // The standby may be silent for longer than a second, and nothing else will tell of that commit.
  test('says it again further and further apart, and then no more', async () => {
    const at = world();
    at.door.missed();
    let before = 0;
    for (const [index, ms] of MISSED_READS_MS.entries()) {
      await at.step(ms - before - 1);
      expect(at.late).toHaveLength(index);
      await at.step(1);
      expect(at.late).toHaveLength(index + 1);
      before = ms;
    }
    await at.step(60 * 60_000);
    expect({ late: at.late, armed: at.armed() }).toEqual({
      late: MISSED_READS_MS.map(() => every),
      armed: 0,
    });
  });

  test('begins anew with the next one missed, also between two of them', async () => {
    const at = world();
    at.door.missed();
    await at.step(COMMIT_HOLD_MS);
    at.door.missed();
    await at.step(COMMIT_HOLD_MS);
    expect(at.late).toHaveLength(2);
    await at.step(60 * 60_000);
    expect(at.late).toHaveLength(1 + MISSED_READS_MS.length);
  });
});

describe('more at the door than it keeps', () => {
  const big = 'x'.repeat(MAX_HELD / 8);

  test('is not kept: its table is read when the first goes on, and once more when it is seen', async () => {
    const { door, step, commit, passed, late, armed } = world();
    const frames: Promise<number>[] = [];
    for (let txid = 1; txid <= 20; txid += 1) {
      frames.push(door.arrive(change(String(txid), txid > 10 ? 'notes' : 'orders', big)));
    }
    await step(COMMIT_HOLD_MS);
    // Those that fit went on in order, and the rest are one read of each table, not a change each.
    expect(passed).toEqual(passed.map((_, at) => String(at + 1)));
    expect(passed.length).toBeGreaterThan(4);
    expect(passed.length).toBeLessThanOrEqual(8);
    expect(late).toEqual([['notes', 'orders']]);
    expect(await frames.at(-1)).toBe(0);
    for (let txid = 1; txid <= 20; txid += 1) commit(String(txid));
    await step(COMMIT_HOLD_MS);
    expect(late).toEqual([
      ['notes', 'orders'],
      ['notes', 'orders'],
    ]);
    expect(armed()).toBe(0);
  });

  test('is read for while the database does not answer, and the room is given back', async () => {
    const { door, step, answerWith, passed, late } = world();
    answerWith(() => new Promise<never>(() => undefined));
    for (let txid = 1; txid <= 20; txid += 1) void door.arrive(change(String(txid), 'orders', big));
    await step(COMMIT_HOLD_MS);
    expect(late).toEqual([['orders']]);
    const kept = passed.length;
    void door.arrive(change('21', 'orders', big));
    await step(COMMIT_HOLD_MS);
    expect(passed).toHaveLength(kept + 1);
    expect(late).toHaveLength(1);
  });

  test('a write that was over before, and many small ones, count as well', async () => {
    const { door, step, commit, passed, late } = world();
    void door.arrive(change('1', 'orders', big));
    for (let at = 0; at < 100_000; at += 1) void door.arrive(change('', 'log'));
    expect(passed).toEqual([]);
    commit('1');
    await step(COMMIT_HOLD_MS);
    expect(passed.length).toBeGreaterThan(1_000);
    expect(passed.length).toBeLessThan(50_000);
    expect(late).toEqual([['log']]);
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

  test('a database that never answers is asked twice a minute, however long it is', async () => {
    const { door, step, answerWith, passed, questions } = world();
    answerWith(() => new Promise<never>(() => undefined));
    void door.arrive(change('7'));
    await step(59_000);
    expect(questions()).toBe(2);
    await step(9 * 60_000);
    expect(questions()).toBeLessThanOrEqual(20);
    const before = questions();
    // Those that come are held no longer for it.
    void door.arrive(change('8'));
    await step(COMMIT_HOLD_MS);
    expect(passed).toEqual(['7', '8']);
    expect(questions() - before).toBeLessThanOrEqual(1);
  });

  test('and is heard once it is back, though none of those it was asked is ever over', async () => {
    const { door, step, commit, answerWith, late, armed, questions } = world();
    const hung: ((seen: SeenCommits) => void)[] = [];
    answerWith(() => new Promise((answer) => hung.push(answer)));
    void door.arrive(change('7'));
    await step(30_000);
    expect(hung).toHaveLength(2);
    answerWith(undefined);
    commit('7');
    await step(35_000);
    expect(late).toEqual([['orders']]);
    expect(armed()).toBe(0);
    // One given up for good takes no place back when it is over after all.
    for (const answer of hung) answer(NONE);
    await step(0);
    void door.arrive(change('8'));
    await step(0);
    expect(questions()).toBe(4);
  });

  test('one that is over after its place was given away decides nothing', async () => {
    const { door, step, answerWith, late, questions } = world();
    const hung: ((seen: SeenCommits) => void)[] = [];
    answerWith(() => new Promise((answer) => hung.push(answer)));
    void door.arrive(change('7'));
    await step(61_000);
    expect(questions()).toBe(3);
    hung[0]?.(Object.assign(() => true, { over: () => true }));
    await step(COMMIT_HOLD_MS);
    expect(late).toEqual([]);
    expect(questions()).toBe(3);
  });

  test('and is asked again once one of them is over', async () => {
    const { door, step, commit, answerWith, late, questions } = world();
    const hung: ((seen: SeenCommits) => void)[] = [];
    answerWith(() => new Promise((answer) => hung.push(answer)));
    void door.arrive(change('7'));
    await step(60_000);
    commit('7');
    answerWith(undefined);
    hung[1]?.(NONE);
    await step(COMMIT_HOLD_MS);
    expect(questions()).toBe(3);
    expect(late).toEqual([['orders']]);
  });

  test('an answer that comes after a newer one takes nothing back', async () => {
    const { door, step, commit, answerWith, passed, questions } = world();
    let late: ((seen: SeenCommits) => void) | undefined;
    answerWith(() => new Promise((answer) => (late = answer)));
    void door.arrive(change('7'));
    await step(4_000);
    commit('7', '8');
    answerWith(undefined);
    await step(4_000);
    expect(questions()).toBe(2);
    late?.(NONE);
    await step(0);
    void door.arrive(change('8'));
    expect(passed).toEqual(['7', '8']);
    expect(questions()).toBe(2);
  });

  test('more of them than are kept by name are told of until every one is seen', async () => {
    const { door, step, answerWith, late, armed } = world({ read: () => true });
    answerWith(() => new Promise<never>(() => undefined));
    const kept = 10_000;
    for (let txid = 1; txid <= kept; txid += 1) void door.arrive(change(String(txid)));
    void door.arrive(change(String(kept + 1), 'notes'));
    await step(COMMIT_HOLD_MS);
    // The database answers again, and the last commit of all is not one of those it shows.
    const upTo = (last: number) => async () => {
      const seen = (txid: string): boolean => Number(txid) <= last;
      return Object.assign(seen, { over: seen });
    };
    answerWith(upTo(kept));
    await step(10_000);
    expect(late[0]).toContain('orders');
    late.length = 0;
    await step(10_000);
    expect(late).toEqual([]);
    answerWith(upTo(kept + 1));
    await step(1_000);
    expect(late).toEqual([['notes']]);
    expect(armed()).toBe(0);
  });

  // `xmax` is one past the newest transaction that is OVER: one that runs still may be numbered above it.
  test('the last of them is waited for though the first answer had not come to its number', async () => {
    const epoch = 2 ** 32;
    const { door, step, answerWith, late, armed } = world({ read: () => true });
    answerWith(() => new Promise<never>(() => undefined));
    for (let txid = 1; txid <= 10_000; txid += 1) void door.arrive(change(String(txid)));
    // Committed in another order than begun, and the count began again between them.
    void door.arrive(change('20001', 'notes'));
    void door.arrive(change(String(epoch - 5), 'orders'));
    await step(COMMIT_HOLD_MS);
    const at = (snapshot: string) => {
      setDbClient(recordingClient().on('pg_current_snapshot', { rows: [{ snapshot }] }));
      return commitReader();
    };
    const [open, before] = [String(epoch + 20_001), String(epoch + 20_000)];
    answerWith(at(`${before}:${before}:`));
    await step(10_000);
    expect(late.flat()).toContain('notes');
    late.length = 0;
    // Everything before it is over, and it alone is not: the oldest that runs is itself.
    answerWith(at(`${open}:${open}:`));
    await step(10_000);
    expect(late).toEqual([]);
    expect(armed()).toBeGreaterThan(0);
    answerWith(at(`${String(epoch + 20_002)}:${String(epoch + 20_002)}:`));
    await step(1_000);
    expect(late).toEqual([['notes', 'orders']]);
    expect(armed()).toBe(0);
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
