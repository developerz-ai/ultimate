// What a custom store is asked before a same-tenant key is judged. `memory-same-tenant.test.ts` holds
// its answers to Postgres's; here is what only a store has: a page that ends, a transaction it is
// told of, and a round trip that costs.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { text, uuid } from './columns';
import { database } from './database';
import { MAX_TARGETS_PER_READ } from './driver-reference-targets';
import { type StoreFixture, storeFixture } from './driver-store-fixture';
import { entity } from './entity';
import { MAX_PAGE_SIZE } from './plan';
import { clearRegistry } from './registry';
import type { AnyColumn } from './types';

const boards = entity('drt_boards', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), slug: text() },
  indexes: [{ on: ['orgId', 'slug'], unique: true }],
});
const countries = entity('drt_countries', {
  shared: 'one list of countries for every org',
  columns: { code: text().primaryKey() },
});
const nodes = entity('drt_nodes', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    slug: text(),
    parent: text()
      .references((): AnyColumn => nodes.slug)
      .nullable(),
  },
  indexes: [{ on: ['orgId', 'slug'], unique: true }],
});
const cards = entity('drt_cards', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    country: text()
      .references(() => countries.code)
      .nullable(),
    board: text()
      .references(() => boards.slug)
      .nullable(),
    from: text()
      .references(() => boards.slug)
      .nullable(),
  },
});
afterAll(() => clearRegistry());

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const [A, B, C] = [id(1), id(2), id(3)];
const REFUSED = 'X_DB_FOREIGN_KEY_VIOLATION';
const card = (n: number, orgId: string, board: string | null, from: string | null = null) => ({
  id: id(n),
  orgId,
  country: null,
  board,
  from,
});
/** `[org, slug]` pairs as boards, in the order the store pages them: by id. */
const asBoards = (pairs: readonly (readonly [string | null, string])[], from = 1_000) =>
  pairs.map(([orgId, slug], at) => ({ id: id(from + at), orgId, slug }));
const upTo = (n: number): readonly number[] => Array.from({ length: n }, (_, at) => at);
const org = (n: number): string => id(900_000 + n);

let store: StoreFixture;
const open = () => database({ boards, cards, nodes }, { driver: store.driver });
beforeEach(async () => {
  store = storeFixture();
  const held = [
    [A, 'popular'],
    [B, 'popular'],
    [C, 'popular'],
    [C, 'secret'],
  ] as const;
  await open().boards.insertAll(
    held.map(([orgId, slug], at) => ({ id: id(10 + at), orgId, slug })),
  );
  store.reads.length = 0;
});

// One read of as many rows as values: A's own `popular` and B's filled it, and C's `secret` read as a
// board that was nowhere, which is accepted: a key into another tenant's row, past every guard.
test('a value many tenants hold does not hide another tenant’s', async () => {
  const batch = [card(20, A, 'popular'), card(21, A, 'secret')];
  await expect(open().cards.insertAll(batch)).rejects.toBeUltimateError(REFUSED);
  await expect(open().cards.insert(card(22, A, 'popular', 'secret'))).rejects.toBeUltimateError(
    REFUSED,
  );
  expect(await open().cards.where({ orgId: A }).limit(9).all()).toEqual([]);
});

test('a board stored in the write’s own transaction is a board, and in another’s is not', async () => {
  const mine = { id: id(30), orgId: B, slug: 'secret' };
  await store.driver.transactor().run(async (tx) => {
    await open().boards.insert(mine, { tx });
    await open().cards.insert(card(31, B, 'secret'), { tx });
    await expect(open().cards.insert(card(32, B, 'secret'))).rejects.toBeUltimateError(REFUSED);
  });
  expect(await open().cards.where({ orgId: B }).limit(9).all()).toHaveLength(1);
});

test('one read a key when the tenant’s own is there, one more to say whose it is', async () => {
  await open().cards.insertAll([card(40, B, 'popular'), card(41, B, 'popular')]);
  expect(store.reads).toEqual([{ entity: 'drt_boards', columns: ['orgId', 'slug'], limit: 2 }]);
  store.reads.length = 0;
  await open().cards.insert(card(42, B, 'nowhere'));
  expect(store.reads.map((read) => read.columns)).toEqual([['orgId', 'slug'], ['slug']]);
});

describe('how often a store is asked', () => {
  test('once for a batch of many tenants that share a value, and never short of a row', async () => {
    const tenants = upTo(1_000);
    store.put(boards, asBoards(tenants.map((n) => [org(n), 'default'] as const)));
    await open().cards.insertAll(tenants.map((n) => card(5_000 + n, org(n), 'default')));
    expect(store.reads).toEqual([
      { entity: 'drt_boards', columns: ['orgId', 'slug'], limit: 1_001 },
    ]);
  });

  // 101 tenants and their 101 slugs are 10,201 possible boards, and every one is there: a page of as
  // many rows as pairs held none of most tenants' own, and those writes were then refused.
  test('for the whole of what tenants and values can name, in pages that hold it', async () => {
    const all = upTo(101);
    const every = all.flatMap((at) => all.map((n) => [org(n), `s${at}`] as const));
    expect(every.length).toBeGreaterThan(MAX_TARGETS_PER_READ);
    store.put(boards, asBoards(every));
    await open().cards.insertAll(all.map((n) => card(60_000 + n, org(n), `s${n}`)));
    const limits = store.reads.map((read) => read.limit);
    expect(limits).toHaveLength(2);
    // What a store may cap a page at: past it, a page cut short would read as one that ended.
    expect(Math.max(...limits)).toBeLessThanOrEqual(MAX_PAGE_SIZE);
  });

  // The values lie together in the store, so a page was one value's holders, and each cost a read.
  test('twice for many values that many others hold, whatever order they lie in', async () => {
    const values = upTo(40).map((n) => `v${n}`);
    const holders = values.flatMap((slug) => upTo(40).map((n) => [org(n), slug] as const));
    store.put(boards, asBoards(holders));
    const batch = values.map((slug, at) => card(70_000 + at, B, slug));
    await expect(open().cards.insertAll(batch)).rejects.toBeUltimateError(REFUSED);
    expect(store.reads.map((read) => read.limit)).toEqual([41, 41]);
  });

  test('not at all about a target no tenant owns', async () => {
    await open().cards.insert({ ...card(80, B, null), country: 'nowhere' });
    expect(store.reads).toEqual([]);
  });
});

// "Nowhere" is accepted, so it has to be proven: by a page with room left on it.
describe('a target elsewhere is never read as one that is nowhere', () => {
  test('behind rows the batch itself answers for', async () => {
    const popular = upTo(50).map((n) => ({ id: id(2_000 + n), orgId: org(n), slug: 'root' }));
    store.put(nodes, [...popular, { id: id(3_000), orgId: C, slug: 'theirs' }]);
    const node = (n: number, slug: string, parent: string | null) => ({
      id: id(n),
      orgId: B,
      slug,
      parent,
    });
    const family = [node(90, 'root', null), node(91, 'leaf', 'root')];
    await expect(
      open().nodes.insertAll([...family, node(92, 'stray', 'theirs')]),
    ).rejects.toBeUltimateError(REFUSED);
    store.reads.length = 0;
    await open().nodes.insertAll(family);
    // `root` is written beside the leaf: whose else it may be is not worth a question.
    expect(store.reads).toHaveLength(0);
  });

  test('behind rows of a store that matches text its own way', async () => {
    store = storeFixture({ foldsCase: true });
    store.put(boards, [
      ...asBoards(upTo(30).map((n) => [org(n), 'SECRET'] as const)),
      ...asBoards([[C, 'secret']], 2_000),
    ]);
    await expect(open().cards.insert(card(93, B, 'secret'))).rejects.toBeUltimateError(REFUSED);
    // And its own board is found behind the look-alikes too.
    store.put(boards, asBoards([[B, 'secret']], 3_000));
    await open().cards.insert(card(94, B, 'secret'));
  });

  // Five rows of the eleven asked for looked like the end, and the next one is somebody else's.
  test('behind a page a store cut short of its limit', async () => {
    store = storeFixture({ foldsCase: true, capsAt: 5 });
    store.put(boards, [
      ...asBoards(upTo(5).map((n) => [org(n), 'SECRET'] as const)),
      ...asBoards([[C, 'secret']], 2_000),
    ]);
    const batch = upTo(10).map((n) => card(300 + n, B, n === 0 ? 'secret' : `nowhere${n}`));
    await expect(open().cards.insertAll(batch)).rejects.toBeUltimateError(REFUSED);
  });

  test('and thousands of look-alikes are a few reads, not one for every two', async () => {
    store = storeFixture({ foldsCase: true });
    store.put(boards, asBoards(upTo(3_000).map((n) => [org(n), 'SECRET'] as const)));
    await open().cards.insert(card(320, B, 'secret'));
    expect(store.reads.map((read) => read.limit)).toEqual([2, 2, MAX_PAGE_SIZE, MAX_PAGE_SIZE]);
  });

  test('behind a row whose tenant nobody wrote: that one refuses as well', async () => {
    store.put(boards, asBoards([[null, 'orphan']]));
    await expect(open().cards.insert(card(95, B, 'orphan'))).rejects.toBeUltimateError(REFUSED);
    const batch = [card(96, B, 'nowhere'), card(97, B, 'orphan')];
    await expect(open().cards.insertAll(batch)).rejects.toBeUltimateError(REFUSED);
  });

  test('behind a parent another writer stored between the two reads', async () => {
    store = storeFixture({
      afterRead: (reads) => {
        if (reads === 1) store.put(boards, asBoards([[B, 'late']], 100));
      },
    });
    store.put(boards, asBoards([[C, 'secret']], 200));
    const batch = [card(98, B, 'late'), card(99, B, 'secret')];
    await expect(open().cards.insertAll(batch)).rejects.toBeUltimateError(REFUSED);
    store.reads.length = 0;
    await open().cards.insert(card(100, B, 'late'));
  });

  test('and a store whose pages never move on is refused, not asked for ever', async () => {
    store = storeFixture({
      foldsCase: true,
      ignoresCursor: true,
      // Nothing in that loop waits on a timer, so the runner's own timeout would never fire.
      afterRead: (reads) => {
        if (reads > 20) expect.unreachable('the store is still being asked');
      },
    });
    store.put(boards, asBoards(upTo(30).map((n) => [org(n), 'SECRET'] as const)));
    await expect(open().cards.insert(card(101, B, 'secret'))).rejects.toBeUltimateError(
      'X_DRIVER_ROW_OUT_OF_SCOPE',
    );
  });
});

test('a whole batch may name parents its own transaction stored', async () => {
  await store.driver.transactor().run(async (tx) => {
    // Every slug is somebody else's too, so a read without the transaction finds only theirs.
    store.put(boards, asBoards(upTo(20).map((n) => [C, `t${n}`] as const)));
    await open().boards.insertAll(
      upTo(20).map((n) => ({ id: id(4_000 + n), orgId: B, slug: `t${n}` })),
      { tx },
    );
    const batch = upTo(20).map((n) => card(4_100 + n, B, `t${n}`));
    await open().cards.insertAll(batch, { tx });
    await expect(open().cards.insertAll(batch)).rejects.toBeUltimateError(REFUSED);
  });
  expect(await open().cards.where({ orgId: B }).count()).toBe(20);
});
