// Single responsibility: the number a memo keys a transaction's reads by. It must move with every
// statement that may change what the next read answers — a write, a lock, a `ROLLBACK TO` — hold
// still between two plain reads, and never be one transaction's twice.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { setDbClient } from './client';
import { recordingClient } from './fake';
import { raw, sql } from './sql';
import { outsideTransaction, withTransaction } from './transaction';
import { transactionRevision } from './transaction-revision';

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
      expect(revision()).toBe(before);
    });
  });

  test.each([
    'update posts set title = $1',
    'select id from posts for update',
    'select pg_advisory_xact_lock(1)',
    'with d as (delete from posts returning id) select * from d',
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
