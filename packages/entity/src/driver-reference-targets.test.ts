// What a custom store is asked before a same-tenant key is judged. `memory-same-tenant.test.ts` holds
// its answers to Postgres's; here is what only a store has: a page that ends, a transaction it is
// told of, and a round trip that costs.

import { afterAll, beforeEach, expect, test } from 'bun:test';
import { text, uuid } from './columns';
import { database } from './database';
import { type StoreFixture, storeFixture } from './driver-store-fixture';
import { entity } from './entity';
import { clearRegistry } from './registry';

const boards = entity('drt_boards', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), slug: text() },
  indexes: [{ on: ['orgId', 'slug'], unique: true }],
});
const cards = entity('drt_cards', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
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
  board,
  from,
});

let store: StoreFixture;
const open = () => database({ boards, cards }, { driver: store.driver });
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
  expect(store.reads).toEqual([{ entity: 'drt_boards', columns: ['orgId', 'slug'], limit: 1 }]);
  store.reads.length = 0;
  await open().cards.insert(card(42, B, 'nowhere'));
  expect(store.reads.map((read) => read.columns)).toEqual([['orgId', 'slug'], ['slug']]);
});
