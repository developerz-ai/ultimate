// Single responsibility: the number a memo keys a transaction's reads by. It must move with every
// statement that may change what the next read answers — a write, a lock, a `ROLLBACK TO` — hold
// still between two plain reads, and never be one transaction's twice.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { setDbClient } from './client';
import { recordingClient } from './fake';
import { raw, sql } from './sql';
import { outsideTransaction, withTransaction } from './transaction';
import { transactionLive, transactionRevision } from './transaction-revision';

beforeEach(() => setDbClient(recordingClient()));
afterEach(() => setDbClient(undefined));

/** What a body throws to have its scope rolled back. */
const undo = new TypeError('undo this one');

const revision = (): number => transactionRevision() ?? expect.unreachable('no open transaction');

describe('transactionRevision', () => {
  test('is undefined outside a transaction, inside outsideTransaction, and once the scope closed', async () => {
    expect(transactionRevision()).toBeUndefined();
    let late: Promise<number | undefined> = Promise.resolve(0);
    const gate = Promise.withResolvers<void>();
    await withTransaction(async () => {
      expect(transactionRevision()).toBeNumber();
      expect(outsideTransaction(() => transactionRevision())).toBeUndefined();
      late = gate.promise.then(() => transactionRevision());
    });
    gate.resolve();
    // A chain the body forgot to await still carries the scope, and that transaction is over.
    expect(await late).toBeUndefined();
  });

  test('holds still between two plain reads', async () => {
    await withTransaction(async (tx) => {
      const before = revision();
      await tx.query(sql`select id from posts`);
      await tx.one(raw('with r as (select 1) select * from r'));
      // Built-ins, a list, and a call that is only text: none of them can have written.
      await tx.query(raw('select count(*), coalesce(sum(n), 0) from t where id in ($1, $2)'));
      await tx.query(raw(`select id from posts where title = 'raise_price(1)' -- raise_price(1)`));
      expect(revision()).toBe(before);
    });
  });

  test.each([
    'select total::numeric(10,2), code::varchar(20) from t',
    'select at::timestamp (3), price::app.price(10,2) from t',
    'select * from (values (1, 2)) v(a, b)',
    'select * from (select count(*) from t) v (n)',
    'with v(n) as (select count(*) from t) select n from v',
    'with recursive v(n) as (values (1) union all select n + 1 from v where n < 9) select n from v',
  ])(
    'holds still for %p: a type with its size and an alias with its columns are no call',
    async (text) => {
      await withTransaction(async (tx) => {
        const before = revision();
        await tx.query(raw(text));
        expect(revision()).toBe(before);
      });
    },
  );

  test.each([
    'update posts set title = $1',
    'select id from posts for update',
    'select pg_advisory_xact_lock(1)',
    'with d as (delete from posts returning id) select * from d',
    'select raise_price(30)',
    'select id from posts where app.touch(id)',
    'select "raisePrice" (30)',
    // Beside what is not one: a slice's bound, a cast's operand, the row after `distinct on`.
    'select tags[1:raise_price(30)] from t',
    'select raise_price(30)::numeric(10,2)',
    'select distinct on (id) raise_price(30) from t',
    'select (select 1), raise_price(30)',
    'select * from (select raise_price(30)) v(n)',
  ])('moves with %p, before it is answered', async (text) => {
    await withTransaction(async (tx) => {
      const before = revision();
      const sending = tx.query(raw(text));
      expect(revision()).not.toBe(before);
      await sending;
    });
  });

  test('a nested scope shares it: its write moves the outer one, and so does its rollback', async () => {
    await withTransaction(async () => {
      const outer = revision();
      await withTransaction(async () => expect(revision()).toBe(outer));
      expect(revision()).toBe(outer);

      let inside = 0;
      await withTransaction(async (tx) => {
        await tx.execute(sql`update posts set likes = 1`);
        inside = revision();
        throw undo;
      }).catch((error: unknown) => expect(error).toBe(undo));
      // The savepoint's rows are gone, so a read made under them is no answer out here.
      expect(revision()).not.toBe(inside);
      expect(revision()).not.toBe(outer);
    });
  });

  test('two transactions never share a number', async () => {
    const seen = new Set<number>();
    for (let turn = 0; turn < 3; turn += 1) {
      await withTransaction(async (tx) => {
        seen.add(revision());
        await tx.execute(sql`update posts set likes = 1`);
        seen.add(revision());
      });
    }
    await Promise.all([
      withTransaction(async () => void seen.add(revision())),
      withTransaction(async () => void seen.add(revision())),
    ]);
    expect(seen.size).toBe(8);
  });
});

describe('transactionLive', () => {
  test('one mark for the root and its savepoints, false once the root is over', async () => {
    expect(transactionLive()).toBeUndefined();
    const marks = new Set<unknown>();
    let mark = transactionLive();
    await withTransaction(async () => {
      mark = transactionLive();
      marks.add(mark);
      await withTransaction(async () => void marks.add(transactionLive()));
      expect(mark?.value).toBe(true);
    });
    expect(marks.size).toBe(1);
    expect(mark?.value).toBe(false);
  });

  test('over as well when it rolled back, and when nobody can say whether it committed', async () => {
    const client = recordingClient();
    for (const lost of [false, true]) {
      setDbClient({
        ...client,
        execute: (fragment) =>
          lost && fragment.text === 'COMMIT'
            ? Promise.reject(new TypeError('socket closed'))
            : client.execute(fragment),
      });
      let mark = transactionLive();
      const ended = await withTransaction(async () => {
        mark = transactionLive();
        if (!lost) throw undo;
      }).catch((error: unknown) => error);
      expect(ended).toMatchObject(
        lost ? { code: 'X_DB_COMMIT_UNKNOWN' } : { message: undo.message },
      );
      expect(mark?.value).toBe(false);
    }
  });
});
