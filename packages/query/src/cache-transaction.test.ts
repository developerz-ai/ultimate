// Single responsibility: what a read made INSIDE a transaction may leave behind, which is nothing.
// Its rows are nobody else's until the COMMIT and nobody's at all after a rollback, so they reach no
// tier, and the request's own memo forgets them with the transaction. Over a fake whose writes and
// rollbacks are its own; the same story on Postgres is `cache-transaction.live`.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { CacheTier } from '@ultimat3/cache';
import {
  declareTags,
  invalidateTags,
  isolateDeclaredTags,
  isolateTiers,
  lruTier,
  registerTier,
  resetTiers,
  tag,
} from '@ultimat3/cache';
import { type Ctx, ctxOf } from '@ultimat3/core';
import { recordingClient, setDbClient, sql, withTransaction } from '@ultimat3/db';
import { memoryTransactor } from '@ultimat3/entity';
import { readFresh, readOnce, readThrough } from './cache';

const restoreTags = isolateDeclaredTags();
declareTags(['plan']);
const PLAN = tag('plan');

let restoreTiers: (() => void) | undefined;
let lru: CacheTier;
/** The one row, and how often it was read. */
let price = 10;
let reads = 0;

beforeEach(() => {
  restoreTiers = isolateTiers();
  resetTiers();
  lru = lruTier();
  registerTier(lru);
  setDbClient(recordingClient());
  price = 10;
  reads = 0;
});

afterEach(() => {
  setDbClient(undefined);
  restoreTiers?.();
});

afterAll(() => restoreTags());

const source = async (): Promise<number> => {
  reads += 1;
  return price;
};
const cached = (ctx: Ctx = ctxOf({})): Promise<number> =>
  readThrough(ctx, 'plan', 60_000, source, [PLAN]);
const stored = async (): Promise<unknown> => (await lru.get('plan'))?.value;

/** A write as a handler makes one: a statement on the open transaction, undone if it rolls back. */
const raise = (to: number): Promise<number> =>
  withTransaction(async (tx) => {
    const before = price;
    tx.onRollback(() => {
      price = before;
    });
    price = to;
    return tx.execute(sql`update plan set price = ${to}`);
  });

const refused = new TypeError('payment refused');
const swallow = (error: unknown): void => {
  if (error !== refused) throw error;
};

describe('a cached read inside a transaction', () => {
  test('sees its own write and publishes nothing; after a rollback every visitor gets the real row', async () => {
    await withTransaction(async () => {
      await raise(999);
      expect(await cached()).toBe(999);
      // Another visitor, while the transaction is still open.
      expect(await stored()).toBeUndefined();
      throw refused;
    }).catch(swallow);
    expect(await stored()).toBeUndefined();
    expect(await cached()).toBe(10);
  });

  test('is not answered by an entry already cached, which would hide the write it just made', async () => {
    expect(await cached()).toBe(10);
    await withTransaction(async () => {
      await raise(999);
      expect(await cached()).toBe(999);
    });
  });

  test('a rollback leaves the entry it never touched: still served, still right', async () => {
    expect(await cached()).toBe(10);
    await withTransaction(async (tx) => {
      await raise(999);
      // The bust an action hands to the commit (`action`'s `bustAfterCommit`): never fired here.
      tx.onCommit(() => void invalidateTags([PLAN]));
      throw refused;
    }).catch(swallow);
    reads = 0;
    expect(await cached()).toBe(10);
    expect(reads).toBe(0);
  });

  test('a commit busts the entry, and the next visitor stores the committed row', async () => {
    expect(await cached()).toBe(10);
    const busted = Promise.withResolvers<void>();
    await withTransaction(async (tx) => {
      await raise(999);
      expect(await cached()).toBe(999);
      expect(await stored()).toBe(10);
      tx.onCommit(() => void invalidateTags([PLAN]).then(() => busted.resolve()));
    });
    await busted.promise;
    expect(await stored()).toBeUndefined();
    expect(await cached()).toBe(999);
    expect(await stored()).toBe(999);
  });

  test('does not lead or join another visitor`s load of the same key', async () => {
    const outside = Promise.withResolvers<number>();
    const visitor = readThrough(ctxOf({}), 'plan', 60_000, () => outside.promise, [PLAN]);
    await withTransaction(async () => {
      await raise(999);
      expect(await cached()).toBe(999);
    });
    outside.resolve(10);
    expect(await visitor).toBe(10);
  });
});

describe('the request memo across a transaction', () => {
  test.each(['readOnce', 'readFresh'] as const)(
    '%s: a value read inside is gone with a rollback, in the same request',
    async (name) => {
      const ctx = ctxOf({});
      const read = name === 'readOnce' ? readOnce : readFresh;
      await withTransaction(async () => {
        await raise(999);
        expect(await read(ctx, 'plan', source)).toBe(999);
        throw refused;
      }).catch(swallow);
      expect(await readOnce(ctx, 'plan', source)).toBe(10);
    },
  );

  test('a savepoint that rolls back takes its reads with it, and the outer scope reads again', async () => {
    const ctx = ctxOf({});
    await withTransaction(async () => {
      expect(await readOnce(ctx, 'plan', source)).toBe(10);
      await withTransaction(async () => {
        await raise(999);
        expect(await readOnce(ctx, 'plan', source)).toBe(999);
        throw refused;
      }).catch(swallow);
      expect(await readOnce(ctx, 'plan', source)).toBe(10);
    });
  });

  test('a row read before the lock is read again after it', async () => {
    const ctx = ctxOf({});
    expect(await readOnce(ctx, 'plan', source)).toBe(10);
    await withTransaction(async (tx) => {
      await tx.query(sql`select id from plan for update`);
      // Another session committed while this one waited for the lock.
      price = 20;
      await tx.query(sql`select id from plan for update`);
      expect(await readOnce(ctx, 'plan', source)).toBe(20);
    });
  });

  test('with no write between them, two reads in one transaction are still one execution', async () => {
    const ctx = ctxOf({});
    await withTransaction(async () => {
      await Promise.all([cached(ctx), cached(ctx)]);
      await cached(ctx);
    });
    expect(reads).toBe(1);
  });
});

describe('the memory transaction, which an app`s unit tests run on', () => {
  test('publishes nothing either, and its reads are not the request`s after a rollback', async () => {
    const ctx = ctxOf({});
    await memoryTransactor()
      .run(async () => {
        price = 999;
        expect(await cached(ctx)).toBe(999);
        expect(await readOnce(ctx, 'other', source)).toBe(999);
        expect(await readFresh(ctx, 'other', source)).toBe(999);
        throw refused;
      })
      .catch(swallow);
    price = 10;
    expect(await stored()).toBeUndefined();
    expect(await cached(ctx)).toBe(10);
    expect(await readOnce(ctx, 'other', source)).toBe(10);
  });

  test('once it has ended, a promise it left behind reads through the tiers again', async () => {
    const gate = Promise.withResolvers<void>();
    let late: Promise<number> = Promise.resolve(0);
    await memoryTransactor().run(async () => {
      late = gate.promise.then(() => cached());
    });
    gate.resolve();
    expect(await late).toBe(10);
    expect(await stored()).toBe(10);
  });
});
