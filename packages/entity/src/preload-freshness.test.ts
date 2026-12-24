// A job that polls a row with `findById` until another process changes it. The row was a foreign key
// on a page read earlier, so every poll was served from that page's preload and the job read the
// first answer until its attempt ended. Statements are counted, never rows guessed at.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  type Clock,
  ctxOf,
  instrument,
  resetInstrumentation,
  runWithContext,
  userActor,
} from '@ultimat3/core';
import {
  db,
  type RecordingClient,
  raw,
  recordingClient,
  setDbClient,
  withTransaction,
} from '@ultimat3/db';
import { text, uuid } from './columns';
import { entity } from './entity';
import { postgresRepo } from './pg-driver';
import { MAX_AGE_AFTER_BUST_MS, MAX_PRELOAD_AGE_MS } from './preload-freshness';
import { clearRegistry } from './registry';

const users = entity('fresh_users', {
  columns: { id: uuid().primaryKey(), name: text() },
});
const posts = entity('fresh_posts', {
  columns: { id: uuid().primaryKey(), authorId: uuid().references(() => users.id) },
});

const idAt = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const AUTHOR = idAt(20);

let client: RecordingClient;
let now = 0;
const clock: Clock = { now: () => new Date(now), monotonic: () => now };

beforeEach(() => {
  now = Date.parse('2026-12-23T10:00:00Z');
  client = recordingClient();
  client.on('from "fresh_posts"', {
    rows: [
      { id: idAt(10), author_id: AUTHOR },
      { id: idAt(11), author_id: idAt(21) },
    ],
  });
  client.on('from "fresh_users"', {
    rows: [
      { id: AUTHOR, name: 'a' },
      { id: idAt(21), name: 'b' },
    ],
  });
  setDbClient(client);
});

afterAll(() => {
  setDbClient(undefined);
  clearRegistry();
});

const inJob = <T>(work: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ clock, actor: userActor({ id: idAt(90) }) }), work);
const page = () => postgresRepo(posts).findMany();
const poll = () => postgresRepo(users).findById(AUTHOR);
const reads = (): number =>
  client.statements.filter((s) => s.text.includes('from "fresh_users"')).length;
const bust = (): void =>
  instrument('cache.invalidate', { tags: ['post'], busted: [], durationMs: 0, errors: [] });

describe('a preloaded row is served to the loop it was read for, and not to a poll', () => {
  test('polled past its age, the row is read again, every time', async () => {
    await inJob(async () => {
      await page();
      await poll();
      await poll();
      expect(reads()).toBe(1);
      for (const seen of [2, 3, 4]) {
        now += MAX_PRELOAD_AGE_MS;
        await poll();
        expect(reads()).toBe(seen);
      }
    });
  });

  test('a loop slower than the age reads each row once, never the rest of the page', async () => {
    await inJob(async () => {
      for (const post of (await page()).rows) {
        await postgresRepo(users).findById(post.authorId);
        now += MAX_PRELOAD_AGE_MS;
      }
    });
    const sent = client.statements.filter((s) => s.text.includes('from "fresh_users"'));
    expect(sent.map((s) => s.values)).toEqual([
      [AUTHOR, idAt(21), 2],
      [idAt(21), 1],
    ]);
  });

  test('a clock set back serves nothing from after it', async () => {
    await inJob(async () => {
      await page();
      await poll();
      now -= 1;
      await poll();
      expect(reads()).toBe(2);
    });
  });
});

describe('a cache bust says some row was rewritten', () => {
  test("the request's own bust drops what it preloaded at once", async () => {
    await inJob(async () => {
      await page();
      await poll();
      // A raw statement is no write this package sees; the bust that follows it is.
      await db().execute(raw(`update fresh_users set name = 'z'`));
      bust();
      await poll();
      expect(reads()).toBe(2);
    });
  });

  // Any other suite's teardown does this. The listener was thought to be there still, and from then
  // on no bust of the process was heard.
  test('and still does after a suite dropped every subscription', async () => {
    await inJob(async () => {
      await page();
      await poll();
    });
    resetInstrumentation();
    await inJob(async () => {
      await page();
      await poll();
      const before = reads();
      bust();
      await poll();
      expect(reads()).toBe(before + 1);
    });
  });

  test('a bust elsewhere shortens the age, and never splits a running loop', async () => {
    await inJob(async () => {
      await page();
      await poll();
      // Outside this job's context, as a broadcast or another request's action is.
      runWithContext(ctxOf({}), bust);
      await poll();
      expect(reads()).toBe(1);
      now += MAX_AGE_AFTER_BUST_MS;
      await poll();
      expect(reads()).toBe(2);
    });
  });

  test('with no bust the shorter age means nothing', async () => {
    await inJob(async () => {
      await page();
      await poll();
      now += MAX_AGE_AFTER_BUST_MS;
      await poll();
      expect(reads()).toBe(1);
    });
  });
});

describe('the end of a transaction', () => {
  test('a row preloaded before it is read again after it', async () => {
    await inJob(async () => {
      await page();
      await poll();
      await withTransaction(async () => {
        await postgresRepo(posts).findById(idAt(10));
        await db().execute(raw(`update fresh_users set name = 'z'`));
      });
      await poll();
      expect(reads()).toBe(2);
    });
  });

  // Such a page leaves nothing to preload from, and it was all the transaction read.
  test.each(['a row', 'no row'])(
    'and after one that only read a page without references: %s',
    async (found) => {
      client.on('from "fresh_users" where', {
        rows: found === 'a row' ? [{ id: AUTHOR, name: 'a' }] : [],
      });
      client.on('from "fresh_users"', { rows: [{ id: AUTHOR, name: 'a' }] });
      await inJob(async () => {
        await page();
        await poll();
        await withTransaction(async () => {
          await postgresRepo(users).findMany();
          await db().execute(raw(`update fresh_users set name = 'z'`));
        });
        const before = reads();
        await poll();
        expect(reads()).toBe(before + 1);
      });
    },
  );

  test('inside one transaction a loop still batches', async () => {
    await inJob(() =>
      withTransaction(async () => {
        for (const post of (await page()).rows) await postgresRepo(users).findById(post.authorId);
      }),
    );
    expect(reads()).toBe(1);
  });
});

describe('rows gone stale are read back a few at a time', () => {
  /** The rows a `findMany` with no limit answers. */
  const PAGE = 50;
  const authorAt = (n: number): string => idAt(1_000 + (n % PAGE));
  /** Ids asked for, over every statement: each one's binds but its `limit`. */
  const asked = (): number =>
    client.statements
      .filter((s) => s.text.startsWith('select') && s.text.includes('from "fresh_users"'))
      .reduce((sum, s) => sum + s.values.length - 1, 0);
  const widePage = async (): Promise<void> => {
    const at = Array.from({ length: PAGE }, (_, n) => n);
    client.on('from "fresh_posts"', {
      rows: at.map((n) => ({ id: idAt(5_000 + n), author_id: authorAt(n) })),
    });
    client.on('from "fresh_users"', { rows: at.map((n) => ({ id: authorAt(n), name: 'a' })) });
    await page();
  };

  test('two lookups and a write per iteration: never the page again on each', async () => {
    await inJob(async () => {
      await widePage();
      for (let n = 0; n < PAGE; n += 1) {
        await postgresRepo(users).findById(authorAt(n));
        await postgresRepo(users).findById(authorAt(n + 1));
        await postgresRepo(users).delete(idAt(9_999));
      }
    });
    // The page once, then one row and at most eight per iteration. It was the page's rows squared.
    expect(asked()).toBeLessThanOrEqual(PAGE * 10);
  });

  test('one write, then a loop over the page: three statements for its fifty rows', async () => {
    await inJob(async () => {
      await widePage();
      await postgresRepo(users).findById(authorAt(0));
      await postgresRepo(users).delete(idAt(9_999));
      const before = reads();
      for (let n = 0; n < PAGE; n += 1) await postgresRepo(users).findById(authorAt(n));
      // 1, 8 and the 41 left.
      expect(reads() - before).toBe(3);
    });
  });
});
