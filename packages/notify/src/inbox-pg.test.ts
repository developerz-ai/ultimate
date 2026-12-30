// The Postgres inbox over a recording executor. The statements are the contract here — a page that
// forgets its tail key drops rows at a boundary, and a `mark read` that forgets its recipient is a
// write into somebody else's inbox.

import { describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import type { InboxStore } from './inbox';
import { memoryInboxStore } from './inbox';
import {
  postgresInboxStore,
  SQL_NOTIFY_INBOX_ADD,
  SQL_NOTIFY_INBOX_MARK_READ,
  SQL_NOTIFY_INBOX_MARK_SEEN,
  SQL_NOTIFY_INBOX_PAGE,
  SQL_NOTIFY_INBOX_PURGE,
  SQL_NOTIFY_INBOX_TABLE,
} from './inbox-pg';
import { PURGE_BATCH } from './purge-batches';

const AT = new Date('2026-08-24T09:00:00Z');

interface Call {
  readonly sql: string;
  readonly params: readonly unknown[];
}

const recording = (rows: readonly unknown[], calls: Call[]): PgExecutor => ({
  query: <R>(sql: string, params: readonly unknown[]): Promise<readonly R[]> => {
    calls.push({ sql, params });
    return Promise.resolve(rows as readonly R[]);
  },
});

describe('unit · postgres inbox', () => {
  test('add is keyed on (recipient, notifier, key), and the id is injectable', async () => {
    const calls: Call[] = [];
    const store = postgresInboxStore({
      executor: recording(
        [
          {
            id: 'fixed-id',
            recipient: 'ana',
            notifier: 'post.liked',
            key: 'like:p1',
            params: { postId: 'p1' },
            created_at: AT,
            seen_at: null,
            read_at: null,
          },
        ],
        calls,
      ),
      // A `random = Math.random` default parameter is the repo's injectable seam; this is the
      // same shape for an id, so shipped source never calls a die a test cannot control.
      newId: () => 'fixed-id',
    });

    const row = await store.add({
      recipient: 'ana',
      notifier: 'post.liked',
      key: 'like:p1',
      params: { postId: 'p1' },
      createdAt: AT,
    });

    expect(row.id).toBe('fixed-id');
    expect(row.readAt).toBeNull();
    expect(calls[0]?.sql).toBe(SQL_NOTIFY_INBOX_ADD);
    expect(calls[0]?.params.slice(6)).toEqual([null, null, null]);
    expect(SQL_NOTIFY_INBOX_TABLE).toContain('unique (recipient, notifier, key)');
  });

  test('an add that answers no row looks again in a fresh statement, and returns the stored row', async () => {
    // Under READ COMMITTED a concurrent writer that commits while the insert waits leaves the
    // statement answering nothing (`inbox-pg.live.test.ts` races it on a real server).
    const calls: Call[] = [];
    const stored = {
      id: 'stored-id',
      recipient: 'ana',
      notifier: 'post.liked',
      key: 'like:p1',
      params: {},
      created_at: AT,
      seen_at: null,
      read_at: null,
    };
    const store = postgresInboxStore({
      executor: {
        query: <R>(sql: string, params: readonly unknown[]): Promise<readonly R[]> => {
          calls.push({ sql, params });
          return Promise.resolve((calls.length === 1 ? [] : [stored]) as unknown as readonly R[]);
        },
      },
      newId: () => 'made-up-id',
    });
    const row = await store.add({
      recipient: 'ana',
      notifier: 'post.liked',
      key: 'like:p1',
      params: {},
      createdAt: AT,
    });
    expect(row.id).toBe('stored-id');
    expect(calls.map((call) => call.sql)).toEqual([SQL_NOTIFY_INBOX_ADD, SQL_NOTIFY_INBOX_ADD]);
    expect(calls[1]?.params).toEqual(calls[0]?.params ?? []);
  });

  // `on conflict` names no index, so an id of an app's own that is already taken is no error of Postgres.
  test('an add that stores nothing and meets nothing is refused, never answered as written', async () => {
    const store = postgresInboxStore({ executor: recording([], []), newId: () => 'taken' });
    const write = { recipient: 'ana', notifier: 'post.liked', key: 'like:p1', params: {} };
    await expect(store.add({ ...write, createdAt: AT })).rejects.toMatchObject({
      code: 'X_INVARIANT',
    });
  });

  test('list maps the row shape back, and an unread-only page says so in a parameter', async () => {
    const calls: Call[] = [];
    const store = postgresInboxStore({
      executor: recording(
        [
          {
            id: 'row-1',
            recipient: 'ana',
            notifier: 'post.liked',
            key: 'like:p1',
            params: { postId: 'p1' },
            created_at: '2026-08-24T09:00:00.000Z',
            seen_at: '2026-08-24T09:01:00.000Z',
            read_at: null,
          },
        ],
        calls,
      ),
    });

    const page = await store.list({ recipient: 'ana', unreadOnly: true, limit: 10 });
    expect(calls[0]?.params).toEqual(['ana', true, 10]);
    // A `timestamptz` may arrive as a Date or as a string depending on the driver; both become a
    // Date here, so a page never hands a caller two different types for one column.
    expect(page[0]?.createdAt).toEqual(AT);
    expect(page[0]?.seenAt).toEqual(new Date('2026-08-24T09:01:00.000Z'));
    expect(page[0]?.readAt).toBeNull();
  });

  test('an unread count with no row back is zero, never undefined', async () => {
    const empty = postgresInboxStore({ executor: recording([], []) });
    expect(await empty.unreadCount('ana')).toBe(0);
    const counted = postgresInboxStore({ executor: recording([{ unread: 7 }], []) });
    expect(await counted.unreadCount('ana')).toBe(7);
  });

  // `(notifier, key)` and not `id`: the memory store's id is `JSON.stringify([recipient, notifier,
  // key])` and this one's is a UUIDv7 Postgres orders by its 16 bytes, so ordering on `id` gave the
  // two stores two total orders that agree on nothing. `collate "C"` because the memory store
  // compares by code point and a database under an ICU or `en_US.UTF-8` collation does not.
  test('the page orders by (created_at desc, notifier, key) under the C collation', () => {
    expect(SQL_NOTIFY_INBOX_PAGE).toContain(
      'order by created_at desc, notifier collate "C", key collate "C"',
    );
    expect(SQL_NOTIFY_INBOX_PAGE).not.toContain('order by created_at desc, id');
    // The tail is unique within a recipient only because the table says so.
    expect(SQL_NOTIFY_INBOX_TABLE).toContain('unique (recipient, notifier, key)');
  });

  test('the unread index is PARTIAL, because `read_at is null` is the query every page load runs', () => {
    expect(SQL_NOTIFY_INBOX_TABLE).toContain(
      'on x_notify_inbox (recipient, created_at desc) where read_at is null',
    );
  });

  test('every write is scoped by recipient, so a stranger id reaches no row', async () => {
    const calls: Call[] = [];
    const store = postgresInboxStore({ executor: recording([], calls) });
    // A well-formed id belonging to somebody else — `markRead` screens malformed ones out before
    // the statement runs, and this test is about the recipient scope, not that screen.
    await store.markRead({
      recipient: 'ana',
      ids: ['0199ae2f-1a4f-7b0a-9b7f-4f3b2c1d0e9a'],
      at: AT,
    });
    await store.markSeen({ recipient: 'ana', at: AT });
    expect(SQL_NOTIFY_INBOX_MARK_READ).toContain('where recipient = $1 and id = any($2::uuid[])');
    expect(SQL_NOTIFY_INBOX_MARK_SEEN).toContain('where recipient = $1 and seen_at is null');
    expect(calls.map((call) => call.params[0])).toEqual(['ana', 'ana']);
  });
});

/**
 * The two drivers must screen the page bound identically, because they are one interface an app
 * swaps between boot modes. They did not: the memory store's `slice(0, NaN)` answered `[]` — an
 * empty inbox reported as the whole of it — while `limit $3` reached Postgres as `NaN` and the
 * driver decided what that meant. `slice(0, Infinity)` was worse still: every row the recipient
 * ever received, out of the call whose own doc says an inbox is a page.
 */
describe('unit · both inbox drivers answer one question one way', () => {
  const pg = (): InboxStore => postgresInboxStore({ executor: recording([], []) });

  for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, 2.5, -1]) {
    test(`limit: ${String(limit)} is refused by BOTH drivers`, async () => {
      await expect(memoryInboxStore().list({ recipient: 'ana', limit })).rejects.toThrow(
        /X_INVARIANT/,
      );
      await expect(pg().list({ recipient: 'ana', limit })).rejects.toThrow(/X_INVARIANT/);
    });
  }

  test('limit: 0 is an empty page from both, and the statement still carries the bound', async () => {
    const calls: Call[] = [];
    const store = postgresInboxStore({ executor: recording([], calls) });
    expect(await store.list({ recipient: 'ana', limit: 0 })).toEqual([]);
    expect(calls[0]?.params[2]).toBe(0);
    expect(await memoryInboxStore().list({ recipient: 'ana', limit: 0 })).toEqual([]);
  });
});

describe('unit · inbox retention', () => {
  // The half a `delete` gets wrong in silence: a read row must age from `read_at` and an unread one
  // from `created_at`. Ageing a read row from `created_at` deletes a notification the moment the
  // recipient opens an old one, which is the opposite of what a read window means.
  test('each half of the statement reads the column its window is about', () => {
    const read = SQL_NOTIFY_INBOX_PURGE.indexOf('$1::timestamptz is not null');
    const unread = SQL_NOTIFY_INBOX_PURGE.indexOf('$2::timestamptz is not null');
    expect(read, 'the read half is present').toBeGreaterThanOrEqual(0);
    expect(unread, 'the unread half is present').toBeGreaterThanOrEqual(0);
    expect(SQL_NOTIFY_INBOX_PURGE.slice(read, unread)).toContain('read_at < $1');
    expect(SQL_NOTIFY_INBOX_PURGE.slice(unread)).toContain('created_at < $2');
    expect(SQL_NOTIFY_INBOX_PURGE.slice(unread)).toContain('read_at is null');
  });

  // `returning id` is what makes the count real. A bare `delete` answers no rows through
  // `PgExecutor`, so the sweep would report zero forever while deleting everything — which reads in
  // a log exactly like a sweep that is not wired at all.
  test('the statement returns the rows it deleted, so the count is not always zero', async () => {
    const calls: Call[] = [];
    const store = postgresInboxStore({
      executor: recording([{ id: 'a' }, { id: 'b' }], calls),
    });
    const deleted = await store.purgeBefore({ read: AT });
    expect(SQL_NOTIFY_INBOX_PURGE).toContain('returning id');
    expect(deleted).toBe(2);
  });

  test('an absent window binds null, so its half of the statement is inert', async () => {
    const calls: Call[] = [];
    const store = postgresInboxStore({ executor: recording([], calls) });
    await store.purgeBefore({ unread: AT });
    expect(calls[0]?.params).toEqual([null, AT, PURGE_BATCH]);
  });

  // Neither window set is the DEFAULT state of every app, and the sweep runs hourly. A statement
  // that matches nothing still costs the scan, so this path must not reach the database at all.
  test('neither window set issues no statement', async () => {
    const calls: Call[] = [];
    const store = postgresInboxStore({ executor: recording([], calls) });
    expect(await store.purgeBefore({})).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

/**
 * `markRead`'s contract (`InboxStore.markRead`) is that an id belonging to nobody is *simply
 * absent* — the memory store skips it. Bound into `any($2::uuid[])`, a caller-supplied id that is
 * not a uuid is Postgres 22P02 instead: the whole batch raises out of the store, so one malformed
 * id in a list of twenty loses the nineteen good ones as well as the answer.
 */
describe('unit · a mark-read batch holding an id that is not a uuid', () => {
  const ID = '0199ae2f-1a4f-7b0a-9b7f-4f3b2c1d0e9a';

  test('binds only the well-formed ids and still marks the good ones', async () => {
    const calls: Call[] = [];
    const store = postgresInboxStore({ executor: recording([{ id: ID }], calls) });

    const marked = await store.markRead({ recipient: 'ana', ids: ['../../etc', ID], at: AT });

    expect(marked).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params[1]).toEqual([ID]);
  });

  test('a batch with no well-formed id answers 0 and never reaches the database', async () => {
    const calls: Call[] = [];
    const store = postgresInboxStore({ executor: recording([{ id: ID }], calls) });

    const marked = await store.markRead({ recipient: 'ana', ids: ['x', ''], at: AT });

    expect(marked).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
