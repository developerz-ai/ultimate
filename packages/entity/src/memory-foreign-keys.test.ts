// A same-tenant key is `(tenant, value)` on both ends, so two tenants may hold the same value: a slug
// unique per org. Deleting one org's row is no business of the other's children. One script on strict
// memory and on Postgres (PGlite), the answers compared, for each thing a key can do on a delete.

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import { ctxOf, logger, runWithContext, userActor } from '@ultimat3/core';
import {
  generateMigration,
  type PgliteClient,
  pgliteClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import { text, uuid } from './columns';
import { type Driver, database, memoryDriver } from './database';
import { entity } from './entity';
import {
  isNoted,
  type MemoryParity,
  resetMemoryParityWarnings,
  setMemoryParity,
} from './memory-parity';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';
import type { OnDelete } from './types';

const boards = entity('mfk_boards', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), slug: text() },
  indexes: [{ on: ['orgId', 'slug'], unique: true }],
});
const cardsWith = (name: string, options: { onDelete?: OnDelete }) =>
  entity(name, {
    columns: {
      id: uuid().primaryKey(),
      orgId: uuid().tenant(),
      board: text()
        .references(() => boards.slug, options)
        .nullable(),
    },
  });
const CARDS = {
  cascade: cardsWith('mfk_cascade', { onDelete: 'cascade' }),
  'set null': cardsWith('mfk_set_null', { onDelete: 'set null' }),
  refuse: cardsWith('mfk_refuse', {}),
};
/** A card's own children: a plain key, and one that goes with it. A `both` row holds two at once. */
const notes = entity('mfk_notes', {
  columns: {
    id: uuid().primaryKey(),
    cardId: uuid().references(() => CARDS.cascade.id),
  },
});
const likes = entity('mfk_likes', {
  columns: {
    id: uuid().primaryKey(),
    cardId: uuid().references(() => CARDS.cascade.id, { onDelete: 'cascade' }),
    boardId: uuid()
      .references(() => boards.id)
      .nullable(),
  },
});
type Action = keyof typeof CARDS;
const ACTIONS = Object.keys(CARDS) as Action[];

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const [ORG_A, ORG_B] = [id(1), id(2)];

let pglite: PgliteClient;
beforeAll(async () => {
  pglite = await pgliteClient();
  const entities = [boards, ...Object.values(CARDS), notes, likes].map((each) => each.$describe());
  const { up } = generateMigration({ entities, name: 'memory foreign keys' });
  for (const statement of statementsOf(up)) await pglite.execute(raw(statement));
  setDbClient(pglite);
}, 30_000);

let before: MemoryParity;
beforeEach(() => {
  before = setMemoryParity('strict');
  resetMemoryParityWarnings();
});
afterEach(async () => {
  setMemoryParity(before);
  await pglite.execute(raw('truncate mfk_boards, mfk_cascade, mfk_set_null, mfk_refuse cascade'));
});
afterAll(async () => {
  setDbClient(undefined);
  clearRegistry();
  await pglite.close();
});

/** Both orgs have a board called `todo`, only B's has a card; `deleted` is whose board goes. */
const play = async (driver: Driver, action: Action, deleted: 'A' | 'B') => {
  const db = database({ boards, cards: CARDS[action] }, { driver });
  await db.boards.insert({ id: id(12), orgId: ORG_B, slug: 'todo' });
  await db.cards.insert({ id: id(22), orgId: ORG_B, board: 'todo' });
  await db.boards.insert({ id: id(11), orgId: ORG_A, slug: 'todo' });
  const [orgId, board] = deleted === 'A' ? [ORG_A, id(11)] : [ORG_B, id(12)];
  const answer = await runWithContext(ctxOf({ actor: userActor({ id: id(9), orgId }) }), () =>
    db.boards.delete(board).then(
      () => 'deleted',
      (error: unknown) => (error as { code?: unknown }).code,
    ),
  );
  const cards = await db.cards.where({ orgId: ORG_B }).orderBy('id').limit(10).all();
  return [answer, ...cards.map((card) => card.board)];
};

test.each(ACTIONS)('%s: a delete leaves another tenant’s children alone', async (action) => {
  const memory = await play(memoryDriver(), action, 'A');
  expect(memory).toEqual(await play(postgresDriver(), action, 'A'));
  expect(memory).toEqual(['deleted', 'todo']);
});

test.each(ACTIONS)('%s: a delete still reaches its own tenant’s', async (action) => {
  const memory = await play(memoryDriver(), action, 'B');
  expect(memory).toEqual(await play(postgresDriver(), action, 'B'));
  const answers = {
    cascade: ['deleted'],
    'set null': ['deleted', null],
    refuse: ['X_DB_FOREIGN_KEY_VIOLATION', 'todo'],
  };
  expect(memory).toEqual(answers[action]);
});

test('not strict, only a delete that would have moved a row is worth saying', async () => {
  setMemoryParity('warn');
  const said = () => isNoted('mfk_cascade', 'mfk_cascade_board_tenant_fkey');
  await play(memoryDriver(), 'cascade', 'A');
  expect(said()).toBe(false);
  await play(memoryDriver(), 'cascade', 'B');
  expect(said()).toBe(true);
});

describe('not strict, through a cascade: what is said is what Postgres does', () => {
  const chain = { boards, cards: CARDS.cascade, notes, likes };
  const open = (driver: Driver) => database(chain, { driver });
  type Chain = ReturnType<typeof open>;
  /** The board, a card on it, and what `more` hangs from the card; then the board is deleted. */
  const deleting = async (driver: Driver, more: (db: Chain) => Promise<unknown>) => {
    const db = open(driver);
    await db.boards.insert({ id: id(11), orgId: ORG_A, slug: 'todo' });
    await db.cards.insert({ id: id(21), orgId: ORG_A, board: 'todo' });
    await more(db);
    return runWithContext(ctxOf({ actor: userActor({ id: id(9), orgId: ORG_A }) }), () =>
      db.boards.delete(id(11)).then(
        () => 'deleted',
        (error: unknown) => (error as { code?: unknown }).code,
      ),
    );
  };
  /** `[code, cause]` per warning; the memory delete itself always goes through. */
  const said = async (more: (db: Chain) => Promise<unknown>) => {
    setMemoryParity('warn');
    const warn = spyOn(logger, 'warn');
    try {
      expect(await deleting(memoryDriver(), more)).toBe('deleted');
      return warn.mock.calls.map(([, fields]) => [fields?.['code'], String(fields?.['cause'])]);
    } finally {
      warn.mockRestore();
      setMemoryParity('strict');
    }
  };

  test('a plain key under a cascade refuses the delete, and the cascade is not claimed', async () => {
    const more = (db: Chain) => db.notes.insert({ id: id(31), cardId: id(21) });
    expect(await deleting(postgresDriver(), more)).toBe('X_DB_FOREIGN_KEY_VIOLATION');
    expect(await said(more)).toEqual([
      [
        'X_DB_FOREIGN_KEY_VIOLATION',
        'a row of "mfk_boards" was deleted while rows of "mfk_notes" reference a "mfk_cascade" row that goes with it by card_id, and the memory driver left them as they were: Postgres refuses the delete with 23503',
      ],
    ]);
  });

  test('two cascades are both said', async () => {
    const more = (db: Chain) => db.likes.insert({ id: id(41), cardId: id(21), boardId: null });
    expect(await deleting(postgresDriver(), more)).toBe('deleted');
    const causes = (await said(more)).map(([code, cause]) => [code, String(cause).slice(-40)]);
    expect(causes).toEqual([
      [undefined, 'they were: Postgres deletes them with it'],
      [undefined, 'they were: Postgres deletes them with it'],
    ]);
  });

  test('a row out of the cascade`s reach is not spoken of', async () => {
    const more = async (db: Chain) => {
      await db.cards.insert({ id: id(22), orgId: ORG_A, board: null });
      await db.notes.insert({ id: id(31), cardId: id(22) });
    };
    expect(await deleting(postgresDriver(), more)).toBe('deleted');
    expect((await said(more)).map(([code]) => code)).toEqual([undefined]);
  });
});
