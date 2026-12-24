// What a same-tenant key accepts and refuses, one script on memory, on a `defineDriver` store and on
// Postgres (PGlite), the answers compared. A slug is unique per org, so both orgs hold `todo`: the key
// asks whether MY org has it, and the first two asked the first row of that name, whoever's it was.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import {
  generateMigration,
  type PgliteClient,
  pgliteClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import { text, uuid } from './columns';
import { type Database, type Driver, database, memoryDriver } from './database';
import { storeFixture } from './driver-store-fixture';
import { entity } from './entity';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';
import type { AnyColumn } from './types';

const boards = entity('mst_boards', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), slug: text() },
  indexes: [{ on: ['orgId', 'slug'], unique: true }],
});
const cards = entity('mst_cards', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    board: text()
      .references(() => boards.slug)
      .nullable(),
  },
});
/** A tree in one table: a row may name one the same statement inserts. */
const nodes = entity('mst_nodes', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    slug: text(),
    parent: text()
      .references((): AnyColumn => nodes.slug)
      .nullable(),
  },
  indexes: [
    { on: ['orgId', 'slug'], unique: true },
    { on: ['orgId', 'id'], unique: true },
  ],
});

const all = { boards, cards, nodes };
type Db = Database<typeof all>;

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const [A, B, C] = [id(1), id(2), id(3)];
const REFUSED = 'X_DB_FOREIGN_KEY_VIOLATION';

let pglite: PgliteClient;
beforeAll(async () => {
  pglite = await pgliteClient();
  const entities = Object.values(all).map((each) => each.$describe());
  const { up } = generateMigration({ entities, name: 'memory same tenant' });
  for (const statement of statementsOf(up)) await pglite.execute(raw(statement));
  setDbClient(pglite);
}, 30_000);
afterAll(async () => {
  setDbClient(undefined);
  clearRegistry();
  await pglite.close();
});

type Step = (db: Db) => Promise<unknown>;

const play = async (driver: Driver, steps: readonly Step[]): Promise<readonly unknown[]> => {
  const db = database(all, { driver });
  await pglite.execute(raw('truncate mst_boards, mst_cards, mst_nodes cascade'));
  // Both orgs' `todo`, A's stored first; `mine` is B's alone, `theirs` A's.
  await db.boards.insert({ id: id(11), orgId: A, slug: 'todo' });
  await db.boards.insert({ id: id(12), orgId: B, slug: 'todo' });
  await db.boards.insert({ id: id(13), orgId: B, slug: 'mine' });
  await db.boards.insert({ id: id(14), orgId: A, slug: 'theirs' });
  const answers: unknown[] = [];
  for (const step of steps) {
    answers.push(
      await step(db).then(
        () => 'ok',
        (error: unknown) => (error as { code?: unknown }).code ?? String(error),
      ),
    );
  }
  return answers;
};

/** Every driver's answers, equal; handed back to say what they are. */
const agree = async (...steps: readonly Step[]): Promise<readonly unknown[]> => {
  const real = await play(postgresDriver(), steps);
  expect(await play(memoryDriver(), steps)).toEqual(real);
  expect(await play(storeFixture().driver, steps)).toEqual(real);
  return real;
};

const card = (n: number, orgId: string, board: string | null) => ({ id: id(n), orgId, board });

test('insert: a value both orgs hold is each one’s own, and one only the other holds is refused', async () => {
  const answers = await agree(
    (db) => db.cards.insert(card(21, A, 'todo')),
    (db) => db.cards.insert(card(22, B, 'todo')),
    (db) => db.cards.insertAll([card(23, B, 'todo'), card(24, A, 'todo')]),
    (db) => db.cards.insert(card(25, B, 'theirs')),
    (db) => db.cards.insertAll([card(26, B, 'todo'), card(27, B, 'theirs')]),
    (db) => db.cards.insert(card(28, A, 'mine')),
    (db) => db.cards.insert(card(29, B, null)),
  );
  expect(answers).toEqual(['ok', 'ok', 'ok', REFUSED, REFUSED, REFUSED, 'ok']);
});

test('update and upsert ask the same question of the row they would leave', async () => {
  const answers = await agree(
    (db) => db.cards.insert(card(21, B, null)),
    (db) => db.cards.where({ orgId: B, id: id(21) }).updateAll({ board: 'todo' }),
    (db) => db.cards.where({ orgId: B, id: id(21) }).updateAll({ board: 'theirs' }),
    (db) => db.cards.upsertAll([card(21, B, 'todo')], { onConflict: ['id'], onMatch: 'nothing' }),
    (db) => db.cards.upsertAll([card(22, B, 'todo')], { onConflict: ['id'], onMatch: 'nothing' }),
    (db) => db.cards.upsertAll([card(23, B, 'theirs')], { onConflict: ['id'], onMatch: 'nothing' }),
    (db) => db.cards.where({ orgId: B, id: id(21) }).updateAll({ board: null }),
  );
  expect(answers).toEqual(['ok', 'ok', REFUSED, 'ok', 'ok', REFUSED, 'ok']);
});

const node = (n: number, orgId: string, slug: string, parent: string | null) => ({
  id: id(n),
  orgId,
  slug,
  parent,
});

test('a row the same statement inserts counts, for its own org', async () => {
  const answers = await agree(
    // A's root is met first, in the batch and then in the table; B's is the one that answers.
    (db) =>
      db.nodes.insertAll([
        node(31, A, 'root', null),
        node(32, B, 'leaf', 'root'),
        node(33, B, 'root', null),
      ]),
    (db) => db.nodes.insertAll([node(34, A, 'only-a', null)]),
    (db) => db.nodes.insertAll([node(35, B, 'x', 'only-b'), node(36, B, 'only-b', null)]),
    (db) => db.nodes.insertAll([node(37, B, 'y', 'only-a')]),
    (db) => db.nodes.insertAll([node(40, A, 'renamed', null), node(41, B, 'old', null)]),
    (db) =>
      runWithContext(ctxOf({ actor: userActor({ id: id(9), orgId: B }) }), () =>
        db.nodes.updateMany([
          { id: id(36), patch: { slug: 'only-b', parent: 'renamed' } },
          { id: id(41), patch: { slug: 'renamed', parent: null } },
        ]),
      ),
  );
  expect(answers).toEqual(['ok', 'ok', 'ok', REFUSED, 'ok', 'ok']);
});

// B's own `root` is only in the batch, and two others hold one: asked for both names at once, a store
// that answers two rows answered those, and `theirs` was read as a node that is nowhere.
test('a parent in the batch does not hide one that is another org’s', async () => {
  const answers = await agree(
    (db) =>
      db.nodes.insertAll([
        node(42, A, 'root', null),
        node(43, C, 'root', null),
        node(44, A, 'theirs', null),
      ]),
    (db) =>
      db.nodes.insertAll([
        node(45, B, 'leaf', 'root'),
        node(46, B, 'root', null),
        node(47, B, 'stray', 'theirs'),
      ]),
  );
  expect(answers).toEqual(['ok', REFUSED]);
});

// An upsert leaves a batch row out when it collides, and a row that is not there is nobody's parent.
describe('what an upsert leaves of its batch', () => {
  const held: Step = (db) =>
    db.nodes.insertAll([
      node(51, A, 'x', null),
      node(52, B, 'was', null),
      node(53, A, 'y', null),
      node(54, B, 'y', null),
    ]);
  const leaf = node(60, B, 'leaf', 'x');

  test('a row it skips is no target, and one it writes or finds there is', async () => {
    const onSlug = { onConflict: ['orgId', 'slug'], onMatch: 'nothing' } as const;
    const answers = await agree(
      held,
      (db) =>
        db.nodes.upsertAll([leaf, node(52, B, 'x', null)], {
          onConflict: ['id'],
          onMatch: 'nothing',
        }),
      (db) =>
        db.nodes.upsertAll([node(61, B, 'p', null), node(61, B, 'x', null), leaf], {
          onConflict: ['id'],
          onMatch: 'nothing',
        }),
      (db) => db.nodes.upsertAll([leaf, node(52, B, 'x', null)], { onConflict: ['orgId', 'id'] }),
      (db) => db.nodes.upsertAll([node(62, B, 'leaf-2', 'y'), node(63, B, 'y', null)], onSlug),
      (db) => db.nodes.upsertAll([node(64, B, 'leaf-3', 'new'), node(65, B, 'new', null)], onSlug),
      (db) => db.nodes.upsertAll([node(66, B, 'leaf-4', 'z'), node(67, A, 'z', null)], onSlug),
    );
    expect(answers).toEqual(['ok', REFUSED, REFUSED, 'ok', 'ok', 'ok', REFUSED]);
  });

  test('a store that cannot say which it skipped is refused, never taken at its word', async () => {
    const steps: readonly Step[] = [
      held,
      (db) =>
        db.nodes.upsertAll([leaf, node(68, B, 'x', null)], {
          onConflict: ['id'],
          onMatch: 'nothing',
        }),
    ];
    // Both rows land, and only the server and this process's own rows know it.
    expect(await play(postgresDriver(), steps)).toEqual(['ok', 'ok']);
    expect(await play(memoryDriver(), steps)).toEqual(['ok', 'ok']);
    expect(await play(storeFixture().driver, steps)).toEqual(['ok', REFUSED]);
  });
});
