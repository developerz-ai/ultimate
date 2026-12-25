// Single responsibility: what a request is answered AFTER a transaction it read in is over, never
// a row older than one it was already shown. The shared table (`memo-after-transaction-fixture`)
// runs here over a fake SQL client and over the memory transaction; `.live` runs it on Postgres.
// What the transaction itself may see and publish is `cache-transaction.test`.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  declareTags,
  isolateDeclaredTags,
  isolateTiers,
  lruTier,
  registerTier,
  resetTiers,
  tag,
} from '@ultimat3/cache';
import { type Ctx, ctxOf, runWithContext, useContext, withChildContext } from '@ultimat3/core';
import {
  currentTx,
  type DbClient,
  db,
  liveTxConnection,
  recordingClient,
  replicatedClient,
  setDbClient,
  sql,
  withReadTransaction,
  withReplicaReads,
  withTransaction,
} from '@ultimat3/db';
import { memoryJournal, memoryTransactor } from '@ultimat3/entity';
import { memoryTxOpen } from '@ultimat3/entity/internal/memory-tx';
import { readFresh, readOnce, readThrough, requestMemo } from './cache';
import { answersAfter, MEMO_CASES, type PriceStore } from './memo-after-transaction-fixture';

const restoreTags = isolateDeclaredTags();
declareTags(['plan']);
const PLAN = tag('plan');
let restoreTiers: (() => void) | undefined;

beforeEach(() => {
  restoreTiers = isolateTiers();
  resetTiers();
  registerTier(lruTier());
  setDbClient(recordingClient());
});

afterEach(() => {
  setDbClient(undefined);
  restoreTiers?.();
});

afterAll(() => restoreTags());

const noop = (): void => undefined;
const undo = new TypeError('undo this one');

interface Hooks {
  onCommit?(effect: () => void): void;
  onRollback(undo: () => void): void;
}

/** One price with read-committed isolation: what a transaction wrote is its own until it commits. */
function fakeStore(
  open: () => Hooks | undefined,
  transaction: PriceStore['transaction'],
  write: (price: number) => Promise<unknown> = async () => undefined,
): PriceStore {
  let committed = 10;
  let pending: number | undefined;
  return {
    transaction,
    price: async () => (open() === undefined ? committed : (pending ?? committed)),
    set: (price) => {
      const tx = open() ?? expect.unreachable('the cases write inside a transaction');
      const before = pending;
      pending = price;
      tx.onRollback(() => {
        pending = before;
      });
      tx.onCommit?.(() => {
        committed = price;
        pending = undefined;
      });
      return write(price);
    },
    setElsewhere: async (price) => {
      committed = price;
    },
  };
}

const sqlStore = (): PriceStore =>
  fakeStore(
    () => (liveTxConnection() === undefined ? undefined : currentTx()),
    (body) => withTransaction(body),
    (price) => db().execute(sql`update plan set price = ${price}`),
  );

const memoryStore = (): PriceStore =>
  fakeStore(
    () => {
      const tx = memoryJournal();
      return tx !== undefined && memoryTxOpen(tx) ? tx : undefined;
    },
    (body) => memoryTransactor().run(body),
  );

describe('a SQL transaction the request read in is over', () => {
  test.each(MEMO_CASES.map((one) => [one.name, one] as const))('%s', (_name, one) =>
    answersAfter(one, sqlStore()),
  );
});

describe('a memory transaction the request read in is over', () => {
  test.each(MEMO_CASES.map((one) => [one.name, one] as const))('%s', (_name, one) =>
    answersAfter(one, memoryStore()),
  );
});

describe('beyond the table', () => {
  test('a COMMIT whose answer was lost: the read that finds out is not the one from before', async () => {
    // Neither `onCommit` nor `onRollback` runs then, and the error says to read the row back.
    const inner = recordingClient();
    const lost: DbClient = {
      ...inner,
      execute: (fragment) =>
        fragment.text === 'COMMIT'
          ? Promise.reject(new TypeError('socket closed'))
          : inner.execute(fragment),
    };
    setDbClient(lost);
    let price = 10;
    const ctx = ctxOf({});
    const read = () => readOnce(ctx, 'price', async () => price);
    expect(await read()).toBe(10);
    const failed = await withTransaction(async () => {
      price = 20;
      expect(await read()).toBe(20);
    }).catch((error: unknown) => error);
    expect(failed).toMatchObject({ code: 'X_DB_COMMIT_UNKNOWN' });
    expect(await read()).toBe(20);
  });

  test.each(['a SQL', 'a memory'])(
    'read inside `onCommit` and `onRollback`, where %s transaction is over already',
    async (kind) => {
      const run = (body: (tx: Hooks) => Promise<void>): Promise<void> =>
        kind === 'a SQL' ? withTransaction(body) : memoryTransactor().run(body);
      for (const ends of ['commit', 'rollback'] as const) {
        let price = 10;
        const ctx = ctxOf({});
        const read = () => readOnce(ctx, 'price', async () => price);
        expect(await read()).toBe(10);
        const shown: Promise<number>[] = [];
        // Moved on by somebody else as it ends, so that what was read inside is no right answer.
        const after = (now: number) => () => {
          price = now;
          shown.push(read());
        };
        await run(async (tx) => {
          tx.onCommit?.(after(21));
          tx.onRollback(after(11));
          price = 20;
          expect(await read()).toBe(20);
          if (ends === 'rollback') throw undo;
        }).catch((error: unknown) => expect(error).toBe(undo));
        expect(await Promise.all(shown)).toEqual([ends === 'commit' ? 21 : 11]);
      }
    },
  );

  test('a cached query is not answered by a tier entry from before, whether or not a bust came', async () => {
    let price = 10;
    const read = (ctx = ctxOf({})) => readThrough(ctx, 'plan', 60_000, async () => price, [PLAN]);
    expect(await read()).toBe(10);
    const ctx = ctxOf({});
    await withTransaction(async (tx) => {
      price = 20;
      await tx.execute(sql`update plan set price = 20`);
      expect(await read(ctx)).toBe(20);
    });
    expect(await read(ctx)).toBe(20);
    // Another request was shown nothing newer: the entry is still its answer until the bust.
    expect(await read()).toBe(10);
  });

  test('a read inside made as another actor counts for the request it is part of', async () => {
    let price = 10;
    const ctx = ctxOf({});
    const read = (on: Ctx) => readOnce(on, 'price', async () => price);
    await runWithContext(ctx, async () => {
      expect(await read(ctx)).toBe(10);
      await withTransaction(async () => {
        price = 20;
        // What `query.as(actor)` does: the same request, a context of its own.
        await withChildContext({}, async () => expect(await read(useContext())).toBe(20));
      });
      expect(await read(ctx)).toBe(20);
    });
  });

  test("after a READ-ONLY transaction the next read is the primary's: a replica may be behind it", async () => {
    const primary = recordingClient().on('select price', { rows: [{ price: 20 }] });
    // Pinned as the real one is: a BEGIN sent through the router would mark the scope as written.
    const pinnable = {
      ...primary,
      reserve: async () => ({ ...primary, release: noop, [Symbol.dispose]: noop }),
    };
    const replica = recordingClient().on('select price', { rows: [{ price: 10 }] });
    setDbClient(replicatedClient(pinnable, replica));
    const source = async () =>
      (await db().query<{ price: number }>(sql`select price from plan`))[0]?.price;
    await withReplicaReads(async (scope) => {
      const ctx = ctxOf({});
      expect(await readOnce(ctx, 'price', source)).toBe(10);
      await withReadTransaction(async () => {
        expect(await readOnce(ctx, 'price', source)).toBe(20);
      });
      expect(await readOnce(ctx, 'price', source)).toBe(20);
      expect(await readFresh(ctx, 'price', source)).toBe(20);
      expect(scope.wrote).toBe(false);
    });
  });
});

describe('what does not make the request read again', () => {
  const counting = () => {
    const ctx = ctxOf({});
    let reads = 0;
    const source = async (): Promise<number> => {
      reads += 1;
      return 10;
    };
    return { ctx, source, reads: () => reads };
  };

  test('a transaction the read opened for itself: `timeoutMs`, row security', async () => {
    const { ctx, source, reads } = counting();
    const framed = () => withReadTransaction(source);
    await readOnce(ctx, 'plan', framed);
    await readOnce(ctx, 'other', framed);
    await readOnce(ctx, 'plan', framed);
    expect(reads()).toBe(2);
  });

  test('a transaction that only wrote: a loop of writes keeps one read of what it checks against', async () => {
    const { ctx, source, reads } = counting();
    for (let item = 0; item < 3; item += 1) {
      await readOnce(ctx, 'plan', source);
      // What `insertAll`, a judged update and a tagged write open on their own.
      await withTransaction((tx) => tx.execute(sql`update item set done = true`));
    }
    expect(reads()).toBe(1);
  });

  test('two reads after it are one, and `requestMemo` holds the one from after', async () => {
    const { ctx, source, reads } = counting();
    await readOnce(ctx, 'plan', source);
    await withTransaction(() => readOnce(ctx, 'plan', source));
    expect(requestMemo(ctx).has('plan')).toBe(false);
    await Promise.all([readOnce(ctx, 'plan', source), readOnce(ctx, 'plan', source)]);
    expect(requestMemo(ctx).has('plan')).toBe(true);
    expect(reads()).toBe(3);
  });
});
