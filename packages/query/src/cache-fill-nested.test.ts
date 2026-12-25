// Single responsibility: a cached read made while another cached one is filled. The outer answer is
// stored for everyone, so what the inner one is answered with may not be a copy this process or this
// request kept from before a bust it has not heard of. `v` is the table.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  type CacheTag,
  type CacheTier,
  declareTags,
  invalidateTags,
  isolateDeclaredTags,
  isolateTiers,
  lruTier,
  memoTier,
  registerTier,
  resetTiers,
  tag,
} from '@ultimat3/cache';
import { type Ctx, ctxOf, runWithContext, systemClock, useContext } from '@ultimat3/core';
import { readsPrimary, withReplicaReads } from '@ultimat3/db';
import { readOnce, readThrough } from './cache';
import { sharedTier } from './shared-tier-fixture';

const restoreTags = isolateDeclaredTags();
declareTags(['writer', 'shelf']);
const WRITER = tag('writer');
const SHELF = tag('shelf');
let restoreTiers: (() => void) | undefined;
let shared: CacheTier;

/** The table, and how often it was read. */
let v = 0;
let reads = 0;
const table = async (): Promise<number> => {
  reads += 1;
  return v;
};

beforeEach(() => {
  restoreTiers = isolateTiers();
  resetTiers();
  shared = sharedTier();
  v = 0;
  reads = 0;
});
afterEach(() => restoreTiers?.());
afterAll(restoreTags);

const cached = (ctx: Ctx, key: string, run: () => Promise<number>, tags: CacheTag[] = [WRITER]) =>
  readThrough(ctx, key, 300_000, run, tags);
const inner = (ctx: Ctx) => cached(ctx, 'inner', table);
const card = (ctx: Ctx, key = 'card') => cached(ctx, key, () => inner(ctx));
const inRequest = <T>(work: (ctx: Ctx) => Promise<T>): Promise<T> => {
  const ctx = ctxOf({});
  return runWithContext(ctx, () => work(useContext()));
};
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Another server writes and busts the shared tier; this process is not told. */
const elsewhere = async (tags: CacheTag[] = [WRITER]) => {
  v += 1;
  await shared.invalidateTags(tags);
};
const bust = () => inRequest(() => invalidateTags([WRITER]));

describe('with a shared tier, the inner one is not answered by a nearer', () => {
  beforeEach(() => {
    registerTier(lruTier());
    registerTier(shared);
  });

  test('which another server`s bust has not reached yet', async () => {
    expect(await inRequest(inner)).toBe(0);
    await elsewhere();
    expect(await inRequest(card)).toBe(1);
    expect((await shared.get<number>('card'))?.value).toBe(1);
  });

  test('nor by what this request was answered with outside', async () => {
    await inRequest(inner);
    await elsewhere();
    await inRequest(async (ctx) => {
      // A fill first: from here on a row read is late enough, and this one came from no table.
      await cached(ctx, 'other', table);
      expect(await inner(ctx)).toBe(0);
      expect(await card(ctx)).toBe(1);
    });
  });

  test('nor through an uncached read made of it', async () => {
    const between = (ctx: Ctx) => readOnce(ctx, 'between', () => inner(ctx));
    await inRequest(inner);
    await elsewhere();
    await inRequest(async (ctx) => {
      await cached(ctx, 'other', table);
      expect(await between(ctx)).toBe(0);
      expect(await cached(ctx, 'card', () => between(ctx))).toBe(1);
    });
  });

  test('nor by the read another request began before the bust', async () => {
    const gate = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    const slow = (ctx: Ctx) =>
      cached(ctx, 'inner', async () => {
        const seen = await table();
        if (seen > 0) return seen;
        began.resolve();
        await gate.promise;
        return seen;
      });
    const first = inRequest((ctx) => cached(ctx, 'card:1', () => slow(ctx)));
    await began.promise;
    await elsewhere();
    const second = inRequest((ctx) => cached(ctx, 'card:2', () => slow(ctx)));
    for (let waited = 0; waited < 20; waited += 1) await turn();
    gate.resolve();
    expect(await first).toBe(0);
    expect(await second).toBe(1);
    expect((await shared.get<number>('card:1'))?.value).toBeUndefined();
  });

  test('it is answered by the shared one, without a read of the table', async () => {
    await inRequest(inner);
    expect(reads).toBe(1);
    await inRequest(card);
    expect(reads).toBe(1);
  });

  test('and many cards at once read it once', async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, n) => inRequest((ctx) => card(ctx, `card:${String(n)}`))),
    );
    expect(reads).toBe(1);
  });
});

// `request-memo` is a tier of one request, and a bust clears only the one of the request that ran it.
describe('with this process` tiers alone', () => {
  beforeEach(() => {
    registerTier(memoTier());
    registerTier(lruTier());
  });

  test('the inner one is not answered by what the request kept from before the bust', async () => {
    await inRequest(async (ctx) => {
      expect(await inner(ctx)).toBe(0);
      v += 1;
      await bust();
      expect(await card(ctx)).toBe(1);
    });
    expect(await inRequest(card)).toBe(1);
  });

  test('and is, by one the process kept', async () => {
    await inRequest(inner);
    await inRequest(card);
    expect(reads).toBe(1);
  });
});

test('an inner read is no older than the outer entry, whatever its own tag says', async () => {
  registerTier(shared);
  await inRequest(async (ctx) => {
    const plain = () => cached(ctx, 'plain', table, [WRITER]);
    const once = (key: string) =>
      cached(ctx, key, () => readOnce(ctx, 'row', table), key === 'shelf' ? [SHELF] : [WRITER]);
    await plain();
    expect(await once('writer:1')).toBe(0);
    // The row moves and only `shelf` is busted: an entry of `shelf` filled now shows the new one.
    await elsewhere([SHELF]);
    expect(await once('shelf')).toBe(1);
    const nested = () => cached(ctx, 'nested', () => once('writer:2'), [SHELF]);
    await elsewhere([SHELF]);
    expect(await nested()).toBe(2);
  });
});

// A fill takes an answer another fill made, by how old it is. When it was asked is not that: it may hold
// one from before, and the tag was busted in between.
describe('an answer asked after a bust, that holds one from before it', () => {
  const gated = () => {
    const [asked, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    return { asked, go };
  };
  /** What an entry filled after the bust makes of `mid`, first asked after it by one filled since before. */
  const filledAfter = async (
    mid: (ctx: Ctx) => Promise<number>,
    before: (ctx: Ctx) => Promise<void>,
  ) => {
    registerTier(shared);
    const { asked, go } = gated();
    return inRequest(async (ctx) => {
      const long = cached(ctx, 'long', async () => {
        await before(ctx);
        asked.resolve();
        await go.promise;
        return mid(ctx);
      });
      await asked.promise;
      await elsewhere();
      // What is known of the tag begins here again, after the bust and before `mid` is asked.
      await cached(ctx, 'other', table);
      go.resolve();
      expect(await long).toBe(0);
      return cached(ctx, 'after', () => mid(ctx));
    });
  };

  test('its own request`s', async () => {
    const row = (ctx: Ctx) => readOnce(ctx, 'row', table);
    const mid = (ctx: Ctx) => readOnce(ctx, 'mid', () => row(ctx));
    expect(await filledAfter(mid, async (ctx) => void (await row(ctx)))).toBe(1);
  });

  test('or one another request is still being answered with', async () => {
    const { asked, go } = gated();
    const slow = (ctx: Ctx) =>
      cached(ctx, 'slow', async () => {
        const seen = await table();
        if (seen > 0) return seen;
        asked.resolve();
        await go.promise;
        return seen;
      });
    let first: Promise<number> | undefined;
    // The first is let go once this one has had the time to join it.
    const joined = async () => {
      for (let waited = 0; waited < 40; waited += 1) await turn();
      go.resolve();
    };
    const mid = (ctx: Ctx) =>
      readOnce(ctx, 'mid', async () => (await Promise.all([slow(ctx), joined()]))[0]);
    const answer = filledAfter(mid, async () => {
      first = inRequest((ctx) => cached(ctx, 'first', () => slow(ctx)));
      await asked.promise;
    });
    expect(await answer).toBe(1);
    expect(await first).toBe(0);
  });
});

// An entry with no tag is filled from the replica, one with a tag from the primary, and a third may ask
// for both: what it holds from the one is no answer for the other.
test('nor is it one read from a replica, where the outer entry has a tag', async () => {
  registerTier(shared);
  const gate = Promise.withResolvers<void>();
  const lagging = async () => {
    if (readsPrimary()) return 1;
    await gate.promise;
    return 0;
  };
  const row = (ctx: Ctx) => cached(ctx, 'row', lagging, []);
  await inRequest((ctx) => cached(ctx, 'first', table));
  await withReplicaReads(async () => {
    const plain = inRequest((ctx) => cached(ctx, 'plain', () => row(ctx), []));
    const both = inRequest((ctx) =>
      cached(ctx, 'both', () => cached(ctx, 'tagged', () => row(ctx)), []),
    );
    for (let waited = 0; waited < 40; waited += 1) await turn();
    gate.resolve();
    expect(await plain).toBe(0);
    expect(await both).toBe(1);
  });
});

test('an entry of a request that lives long is made of nothing it read more than seconds ago', async () => {
  registerTier(shared);
  let at = Date.parse('2026-12-24T10:00:00Z');
  const ctx = ctxOf({ clock: { ...systemClock, now: () => new Date(at) } });
  await runWithContext(ctx, async () => {
    const entry = (key: string) => cached(ctx, key, () => readOnce(ctx, 'row', table), []);
    expect(await entry('1')).toBe(0);
    v = 1;
    // No tag, no bust: what it promises is its `ttlMs`.
    expect(await entry('2')).toBe(0);
    at += 5_000;
    expect(await entry('3')).toBe(1);
  });
});

test('of two entities asked about together, a bust of the second is seen in the second', async () => {
  registerTier(shared);
  let at = Date.parse('2026-12-24T10:00:00Z');
  const ctx = ctxOf({ clock: { ...systemClock, now: () => new Date(at) } });
  await runWithContext(ctx, async () => {
    const entry = (key: string, own: CacheTag) =>
      cached(ctx, key, () => readOnce(ctx, 'row', table), [own]);
    await entry('writer:1', WRITER);
    await entry('shelf:1', SHELF);
    // Both are too old now, and the one that is asked first asks for the two.
    at += 5_000;
    await entry('writer:2', WRITER);
    await entry('shelf:2', SHELF);
    await elsewhere([SHELF]);
    expect(await entry('writer:3', WRITER)).toBe(0);
    expect(await entry('shelf:3', SHELF)).toBe(1);
  });
});
