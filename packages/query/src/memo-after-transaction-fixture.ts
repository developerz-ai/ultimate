// The one table of what a request may be answered once a transaction it read in is over, driven by
// `memo-after-transaction.test` (a fake SQL client, and the memory transaction) and by its `.live`
// twin (Postgres). One table, so the three cannot promise different things.

import { expect } from 'bun:test';
import { type Ctx, ctxOf, runWithContext } from '@ultimat3/core';
import { readFresh, readOnce } from './cache';

/** One stored price, and a transaction over it: what each of the three stores can do. */
export interface PriceStore {
  /** The query, as its `sql` reads it: inside a transaction, on that transaction. */
  readonly price: () => Promise<number>;
  readonly set: (price: number) => Promise<unknown>;
  /** `price`, committed by somebody else while this request runs. */
  readonly setElsewhere: (price: number) => Promise<unknown>;
  readonly transaction: <T>(body: () => Promise<T>) => Promise<T>;
}

/** A request's two queries over the one row, and the read that skips the memo. */
interface Request {
  readonly plain: () => Promise<number>;
  readonly fresh: () => Promise<number>;
  readonly list: () => Promise<number>;
}

export interface MemoCase {
  readonly name: string;
  /** What the plain read AFTER the transaction must answer; the row is 10 when each case starts. */
  readonly answers: number;
  readonly body: (request: Request, store: PriceStore) => Promise<unknown>;
}

const undo = new TypeError('undo this scope');
const undone = async (scope: Promise<unknown>): Promise<void> => {
  await scope.then(
    () => expect.unreachable('the scope was meant to roll back'),
    (error: unknown) => expect(error).toBe(undo),
  );
};

export const MEMO_CASES: readonly MemoCase[] = [
  {
    name: 'a fresh read inside, after the write',
    answers: 20,
    body: (r, s) =>
      s.transaction(async () => {
        await s.set(20);
        expect(await r.fresh()).toBe(20);
      }),
  },
  {
    name: 'a plain read inside, after the write',
    answers: 20,
    body: (r, s) =>
      s.transaction(async () => {
        await s.set(20);
        expect(await r.plain()).toBe(20);
      }),
  },
  {
    name: 'ANOTHER query inside, showing the same row',
    answers: 20,
    body: (r, s) =>
      s.transaction(async () => {
        await s.set(20);
        expect(await r.list()).toBe(20);
      }),
  },
  {
    name: 'a read inside, BEFORE the write',
    answers: 20,
    body: (r, s) =>
      s.transaction(async () => {
        expect(await r.plain()).toBe(10);
        await s.set(20);
      }),
  },
  {
    name: 'no write here: the read inside shows what another session committed',
    answers: 20,
    body: async (r, s) => {
      await s.setElsewhere(20);
      await s.transaction(async () => expect(await r.fresh()).toBe(20));
    },
  },
  {
    name: 'a rollback: the price that was never stored is gone',
    answers: 10,
    body: (r, s) =>
      undone(
        s.transaction(async () => {
          await s.set(20);
          expect(await r.fresh()).toBe(20);
          throw undo;
        }),
      ),
  },
  {
    name: 'a savepoint that rolls back inside a transaction that commits',
    answers: 20,
    body: (r, s) =>
      s.transaction(async () => {
        await s.set(20);
        await undone(
          s.transaction(async () => {
            await s.set(30);
            expect(await r.fresh()).toBe(30);
            throw undo;
          }),
        );
      }),
  },
  {
    name: 'a plain read outside, answered while the transaction was still open',
    answers: 20,
    body: async (r, s) => {
      const wrote = Promise.withResolvers<void>();
      const outside = Promise.withResolvers<void>();
      const committing = s.transaction(async () => {
        await s.set(20);
        expect(await r.fresh()).toBe(20);
        wrote.resolve();
        await outside.promise;
      });
      await wrote.promise;
      await r.plain();
      outside.resolve();
      await committing;
    },
  },
];

/** One case in a request of its own: read, run the case, read again, and once more for the memo. */
export async function answersAfter(one: MemoCase, store: PriceStore): Promise<void> {
  await store.setElsewhere(10);
  const ctx: Ctx = ctxOf({});
  let reads = 0;
  const source = (): Promise<number> => {
    reads += 1;
    return store.price();
  };
  const request: Request = {
    plain: () => readOnce(ctx, 'price', source),
    fresh: () => readFresh(ctx, 'price', source),
    list: () => readOnce(ctx, 'list', source),
  };
  await runWithContext(ctx, async () => {
    expect(await request.plain()).toBe(10);
    await one.body(request, store);
    expect(await request.plain()).toBe(one.answers);
    // Read once more for the transaction, and never again for the same question.
    const settled = reads;
    expect(await request.plain()).toBe(one.answers);
    expect(reads).toBe(settled);
  });
}
