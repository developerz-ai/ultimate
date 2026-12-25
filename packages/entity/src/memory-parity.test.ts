// One script, run on strict memory and on Postgres (PGlite): partial uniques, foreign key actions and
// a failure swallowed inside a transaction. The answers are compared, never written down twice, so a
// refusal here that Postgres does not make is a failing test too. Then the default, which keeps the
// old answers and says once what Postgres would have done.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { resetInstrumentation, subscribe } from '@ultimat3/core';
import {
  generateMigration,
  type PgliteClient,
  pgliteClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import { integer, text, timestamp, uuid } from './columns';
import { type Database, type Driver, database, memoryDriver } from './database';
import { entity } from './entity';
import { invariant } from './invariants';
import {
  DEFAULT_MEMORY_PARITY,
  MEMORY_PARITY,
  type MemoryParity,
  resetMemoryParityWarnings,
  setMemoryParity,
} from './memory-parity';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';
import type { AnyColumn } from './types';

const orgs = entity('mp_orgs', {
  columns: { id: uuid().primaryKey(), name: text(), noteCount: integer().default(0) },
});
const tasks = entity('mp_tasks', {
  columns: {
    id: uuid().primaryKey(),
    ownerId: uuid().references(() => orgs.id, { onDelete: 'cascade' }),
    state: text().nullable(),
    email: text().nullable(),
    slug: text().nullable(),
    deletedAt: timestamp().nullable(),
  },
  indexes: [
    { on: ['ownerId'], unique: true, where: (c) => c.state.eq('open') },
    { on: ['slug'], unique: true, where: (c) => c.deletedAt.isNull() },
    { on: ['email'], expression: 'lower(email)', unique: true },
  ],
});
const labels = entity('mp_labels', {
  columns: { id: uuid().primaryKey(), name: text(), deletedAt: timestamp().nullable() },
  invariants: (c) => [invariant('label_name_once', c.unique(['name']))],
});
const notes = entity('mp_notes', {
  columns: {
    id: uuid().primaryKey(),
    taskId: uuid().references(() => tasks.id, { onDelete: 'cascade' }),
    ownerId: uuid()
      .references(() => orgs.id, { onDelete: 'set null', countedIn: () => orgs.noteCount })
      .nullable(),
  },
});
const bills = entity('mp_bills', {
  columns: { id: uuid().primaryKey(), ownerId: uuid().references(() => orgs.id) },
});
const memos = entity('mp_memos', {
  columns: {
    id: uuid().primaryKey(),
    ownerId: uuid().references(() => orgs.id),
    taskId: uuid().references(() => tasks.id, { onDelete: 'cascade' }),
  },
});
// Two keys into one parent, the cascading one declared (so created) first.
const pairs = entity('mp_pairs', {
  columns: {
    id: uuid().primaryKey(),
    ownerId: uuid().references(() => orgs.id, { onDelete: 'cascade' }),
    payerId: uuid().references(() => orgs.id),
  },
});
const nodes = entity('mp_nodes', {
  columns: {
    id: uuid().primaryKey(),
    parentId: uuid()
      .references((): AnyColumn => nodes.id)
      .nullable(),
  },
});
const all = { orgs, tasks, labels, notes, bills, memos, pairs, nodes };
type Db = Database<typeof all>;

const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

let pglite: PgliteClient;
let postgres: Driver;

beforeAll(async () => {
  pglite = pgliteClient();
  const { up } = generateMigration({
    entities: Object.values(all).map((each) => each.$describe()),
    name: 'memory parity',
    now: new Date('2026-12-23T00:00:00.000Z'),
  });
  for (const statement of statementsOf(up)) await pglite.execute(raw(statement));
  setDbClient(pglite);
  postgres = postgresDriver();
}, 30_000);

let before: MemoryParity;
beforeEach(() => {
  before = setMemoryParity('strict');
  resetMemoryParityWarnings();
});
afterEach(async () => {
  setMemoryParity(before);
  resetInstrumentation();
  await pglite.execute(
    raw(
      'truncate mp_orgs, mp_tasks, mp_labels, mp_notes, mp_bills, mp_memos, mp_pairs, mp_nodes cascade',
    ),
  );
});
afterAll(async () => {
  setDbClient(undefined);
  clearRegistry();
  await pglite.close();
});

const codeOf = (error: unknown): unknown => (error as { code?: unknown }).code ?? String(error);

/** What each step answered — its code when it was refused — and the rows left behind. */
type Step = (db: Db, driver: Driver) => Promise<unknown>;
const play = async (driver: Driver, steps: readonly Step[]): Promise<unknown> => {
  const db = database(all, { driver });
  const answers: unknown[] = [];
  for (const step of steps) {
    try {
      const answer = await step(db, driver);
      answers.push(typeof answer === 'number' || typeof answer === 'string' ? answer : 'ok');
    } catch (error) {
      answers.push(codeOf(error));
    }
  }
  return {
    answers,
    orgs: (await db.orgs.orderBy('id').limit(50).all()).map((row) => [row.id, row.noteCount]),
    tasks: (await db.tasks.orderBy('id').limit(50).all()).map((row) => [row.id, row.state]),
    labels: (await db.labels.orderBy('id').limit(50).all()).map((row) => row.id),
    notes: (await db.notes.orderBy('id').limit(50).all()).map((row) => [row.id, row.ownerId]),
    bills: await db.bills.count(),
    memos: await db.memos.count(),
    pairs: await db.pairs.count(),
    nodes: await db.nodes.count(),
  };
};

/** Both drivers' whole story, equal; the memory one handed back to assert what it must hold. */
const agree = async (...steps: readonly Step[]): Promise<{ readonly answers: unknown[] }> => {
  const real = await play(postgres, steps);
  const memory = await play(memoryDriver(), steps);
  expect(memory).toEqual(real as object);
  return memory as { readonly answers: unknown[] };
};

const org: Step = (db) => db.orgs.insert({ id: id(1), name: 'a' });
const task =
  (n: number, over: Record<string, unknown> = {}): Step =>
  (db) =>
    db.tasks.insert({ id: id(n), ownerId: id(1), ...over });

const DUPLICATE = 'X_DB_UNIQUE_VIOLATION';

describe('strict: a partial unique refuses exactly what Postgres refuses', () => {
  test('two open tasks collide, a closed one and a NULL state do not', async () => {
    const { answers } = await agree(
      org,
      task(10, { state: 'open' }),
      task(11, { state: 'open' }),
      task(12, { state: 'closed' }),
      task(13),
      task(14),
      // Moving INTO the predicate collides as an insert does; leaving it frees the key.
      (db) => db.tasks.update(id(12), { state: 'open' }),
      (db) => db.tasks.update(id(10), { state: 'closed' }),
      (db) => db.tasks.update(id(12), { state: 'open' }),
    );
    expect(answers).toEqual(['ok', 'ok', DUPLICATE, 'ok', 'ok', 'ok', DUPLICATE, 'ok', 'ok']);
  });

  test('a batch and a filtered update are judged whole', async () => {
    const { answers } = await agree(
      org,
      (db) =>
        db.tasks.insertAll([
          { id: id(10), ownerId: id(1), state: 'open' },
          { id: id(11), ownerId: id(1), state: 'open' },
        ]),
      task(12),
      task(13),
      (db) => db.tasks.where({ ownerId: id(1) }).updateAll({ state: 'open' }),
    );
    expect(answers).toEqual(['ok', DUPLICATE, 'ok', 'ok', DUPLICATE]);
  });

  test('a soft-deleted row frees a key only where the predicate says so', async () => {
    const { answers } = await agree(
      org,
      task(10, { slug: 's', email: 'A@x.io' }),
      (db) => db.tasks.delete(id(10)),
      // `slug` is unique among live rows; `lower(email)` among all of them.
      task(11, { slug: 's' }),
      task(12, { slug: 's' }),
      task(13, { email: 'a@X.io' }),
      (db) => db.labels.insert({ id: id(20), name: 'l' }),
      (db) => db.labels.insert({ id: id(21), name: 'l' }),
      (db) => db.labels.delete(id(20)),
      (db) => db.labels.insert({ id: id(22), name: 'l' }),
    );
    expect(answers).toEqual([
      'ok',
      'ok',
      'ok',
      'ok',
      DUPLICATE,
      DUPLICATE,
      'ok',
      DUPLICATE,
      'ok',
      'ok',
    ]);
  });
});

describe('strict: deleting a row does to its children what the key declares', () => {
  const note =
    (n: number, taskId: string): Step =>
    (db) =>
      db.notes.insert({ id: id(n), taskId, ownerId: id(1) });

  test('cascade runs level by level, set null keeps the row, the counters move', async () => {
    await agree(
      org,
      (db) => db.orgs.insert({ id: id(2), name: 'b' }),
      task(10),
      (db) => db.tasks.insert({ id: id(11), ownerId: id(2) }),
      note(20, id(10)),
      note(21, id(11)),
      (db) => db.tasks.where({ id: id(10) }).updateAll({ deletedAt: new Date() }),
      // Task 10 goes with its org, soft-deleted or not, and note 20 with the task; note 21 only
      // loses its org.
      (db) => db.orgs.delete(id(1)),
    );
  });

  test('a key with no action refuses the delete, and nothing it cascaded into is lost', async () => {
    const { answers } = await agree(
      org,
      task(10),
      note(20, id(10)),
      (db) => db.bills.insert({ id: id(30), ownerId: id(1) }),
      (db) => db.orgs.delete(id(1)),
      (db) => db.orgs.where({ id: id(1) }).deleteAll(),
      (db) => db.bills.delete(id(30)),
      (db) => db.orgs.delete(id(1)),
    );
    const REFERENCED = 'X_DB_FOREIGN_KEY_VIOLATION';
    expect(answers.slice(4)).toEqual([REFERENCED, REFERENCED, 'ok', 'ok']);
  });

  test('a plain key refuses a child the cascade would reach only through another table', async () => {
    const { answers } = await agree(
      org,
      task(10),
      (db) => db.memos.insert({ id: id(40), ownerId: id(1), taskId: id(10) }),
      (db) => db.orgs.delete(id(1)),
    );
    expect(answers[3]).toBe('X_DB_FOREIGN_KEY_VIOLATION');
  });

  test('a child the same level cascades away refuses nothing by its other key', async () => {
    const { answers } = await agree(
      org,
      (db) => db.pairs.insert({ id: id(50), ownerId: id(1), payerId: id(1) }),
      (db) => db.orgs.delete(id(1)),
    );
    expect(answers[2]).toBe('ok');
  });

  test('nor when the plain key is the one declared first: memory cannot know the order', async () => {
    // Postgres goes by which key was CREATED first, so it may refuse this. A refusal it would not
    // make is the worse mistake, and only the migrations know which it is.
    const swapped = entity('mp_swapped', {
      columns: {
        id: uuid().primaryKey(),
        payerId: uuid().references(() => orgs.id),
        ownerId: uuid().references(() => orgs.id, { onDelete: 'cascade' }),
      },
    });
    const db = database({ orgs, swapped }, { driver: memoryDriver() });
    await db.orgs.insert({ id: id(1), name: 'a' });
    await db.swapped.insert({ id: id(50), ownerId: id(1), payerId: id(1) });
    await db.orgs.delete(id(1));
    expect(await db.swapped.count()).toBe(0);
  });

  test('a statement deleting a whole tree is checked at its end', async () => {
    const { answers } = await agree(
      (db) => db.nodes.insert({ id: id(1) }),
      (db) => db.nodes.insert({ id: id(2), parentId: id(1) }),
      (db) => db.nodes.delete(id(1)),
      (db) => db.nodes.andWhere('id', 'in', [id(1), id(2)]).deleteAll(),
    );
    expect(answers.slice(2)).toEqual(['X_DB_FOREIGN_KEY_VIOLATION', 2]);
  });
});

describe('strict: a transaction does not outlive a failed statement', () => {
  const bill =
    (n: number, ownerId = id(1)): Step =>
    (db) =>
      db.bills.insert({ id: id(n), ownerId });
  const quietly = async (work: Promise<unknown>): Promise<unknown> => work.catch(codeOf);
  const inTx =
    (body: Step): Step =>
    (db, driver) =>
      driver.transactor().run(() => body(db, driver));

  test('the next statement is refused, a read too, and nothing is kept', async () => {
    const { answers } = await agree(
      org,
      inTx(async (db, driver) => {
        await bill(1)(db, driver);
        await quietly(bill(1)(db, driver));
        return bill(2)(db, driver);
      }),
      inTx(async (db, driver) => {
        await bill(1)(db, driver);
        await quietly(bill(1)(db, driver));
        return db.bills.count();
      }),
    );
    expect(answers.slice(1)).toEqual(['X_DB_STATEMENT_FAILED', 'X_DB_STATEMENT_FAILED']);
  });

  test('a failure swallowed with no statement after it refuses the commit', async () => {
    const { answers } = await agree(
      org,
      inTx(async (db, driver) => {
        await bill(1)(db, driver);
        await quietly(bill(1)(db, driver));
        return 'told ok';
      }),
    );
    expect(answers[1]).toBe('X_DB_TRANSACTION_ABORTED');
  });

  test('a nested run is a savepoint: caught outside it, the transaction goes on', async () => {
    const { answers } = await agree(
      org,
      inTx(async (db, driver) => {
        await bill(1)(db, driver);
        await quietly(inTx(bill(1))(db, driver) as Promise<unknown>);
        // Swallowed inside, its own release is refused, and that is caught here as well.
        const inner = await quietly(
          inTx(async () => quietly(bill(1)(db, driver)))(db, driver) as Promise<unknown>,
        );
        await bill(2)(db, driver);
        return inner;
      }),
    );
    expect(answers[1]).toBe('X_DB_TRANSACTION_ABORTED');
  });

  test("a lock's callback is a savepoint too", async () => {
    const { answers } = await agree(
      org,
      bill(1),
      inTx(async (db, driver) => {
        await quietly(db.orgs.lock(id(1), () => bill(1)(db, driver)));
        const inner = await quietly(db.orgs.lock(id(1), () => quietly(bill(1)(db, driver))));
        await bill(2)(db, driver);
        return inner;
      }),
    );
    expect(answers[2]).toBe('X_DB_TRANSACTION_ABORTED');
  });

  test('a refusal that sent no statement aborts nothing', async () => {
    const { answers } = await agree(
      org,
      inTx(async (db, driver) => {
        await quietly(db.bills.delete(id(99)));
        await quietly(db.orgs.insert({ id: id(2), name: 'a\u0000' }));
        return bill(2)(db, driver);
      }),
    );
    expect(answers[1]).toBe('ok');
  });
});

describe('the default keeps the old answer and says so once', () => {
  const heard = (): Readonly<Record<string, unknown>>[] => {
    const seen: Readonly<Record<string, unknown>>[] = [];
    subscribe('log.record', ({ payload }) => {
      if (payload.message === MEMORY_PARITY) seen.push(payload.fields);
    });
    return seen;
  };

  test('is strict: what Postgres refuses, memory refuses', () => {
    expect(DEFAULT_MEMORY_PARITY).toBe('strict');
  });

  test('a partial duplicate is stored, warned once, naming the index and the switch', async () => {
    setMemoryParity('warn');
    const seen = heard();
    const db = database(all, { driver: memoryDriver() });
    await db.orgs.insert({ id: id(1), name: 'a' });
    for (const n of [10, 11, 12]) {
      await db.tasks.insert({ id: id(n), ownerId: id(1), state: 'open' });
    }
    expect(await db.tasks.count()).toBe(3);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ code: DUPLICATE, entity: 'mp_tasks' });
    expect(String(seen[0]?.['cause'])).toContain('23505');
    expect(String(seen[0]?.['fix'])).toStartWith("setMemoryParity('strict')");
  });

  test('children left by a delete are kept, one line per key', async () => {
    setMemoryParity('warn');
    const seen = heard();
    const db = database(all, { driver: memoryDriver() });
    await db.orgs.insertAll([1, 2].map((n) => ({ id: id(n), name: 'a' })));
    await db.tasks.insertAll([1, 2].map((n) => ({ id: id(10 + n), ownerId: id(n) })));
    await db.bills.insert({ id: id(30), ownerId: id(1) });
    await db.orgs.delete(id(1));
    await db.orgs.delete(id(2));
    expect([await db.tasks.count(), await db.bills.count()]).toEqual([2, 1]);
    expect(seen.map((each) => [each['subject'], each['code']])).toEqual([
      // The bill refuses the first delete whole, its task's cascade with it; the second one cascades.
      ['mp_bills_owner_id_fkey', 'X_DB_FOREIGN_KEY_VIOLATION'],
      ['mp_tasks_owner_id_fkey', undefined],
    ]);
    expect(String(seen[1]?.['cause'])).toContain('Postgres deletes them with it');
  });

  test('a transaction carried on after a caught failure commits, and is warned about', async () => {
    setMemoryParity('warn');
    const seen = heard();
    const driver = memoryDriver();
    const db = database(all, { driver });
    await driver.transactor().run(async () => {
      await db.nodes.insert({ id: id(1) });
      await db.nodes.insert({ id: id(1) }).catch(() => undefined);
      await db.nodes.insert({ id: id(2) });
      await db.nodes.insert({ id: id(3) });
    });
    expect(await db.nodes.count()).toBe(3);
    expect(seen.map((each) => each['subject'])).toEqual(['after-failure:insert', 'commit']);
    expect(String(seen[0]?.['fix'])).toContain('transactor().run(');
  });

  test('nothing to diverge on, nothing said', async () => {
    setMemoryParity('warn');
    const seen = heard();
    const driver = memoryDriver();
    const db = database(all, { driver });
    await db.orgs.insert({ id: id(1), name: 'a' });
    await db.tasks.insert({ id: id(10), ownerId: id(1), state: 'open' });
    await db.tasks.insert({ id: id(11), ownerId: id(1), state: 'closed' });
    await driver.transactor().run(() => db.nodes.insert({ id: id(1) }));
    await db.nodes.delete(id(1));
    expect(seen).toEqual([]);
  });
});

describe('an index whose key this process cannot compute', () => {
  const slugs = entity('mp_slugs', {
    columns: { id: uuid().primaryKey(), slug: text() },
    indexes: [{ on: ['slug'], expression: "md5(slug || 'x')", unique: true }],
  });

  test('is said once, in either mode, and refuses nothing', async () => {
    for (const mode of ['warn', 'strict'] as const) {
      setMemoryParity(mode);
      resetMemoryParityWarnings();
      const seen: unknown[] = [];
      const off = subscribe('log.record', ({ payload }) => {
        if (payload.message === MEMORY_PARITY) seen.push(payload.fields['cause']);
      });
      const db = database({ slugs }, { driver: memoryDriver() });
      await db.slugs.insertAll([1, 2].map((n) => ({ id: id(n), slug: 'same' })));
      await db.slugs.insert({ id: id(3), slug: 'same' });
      off();
      expect(seen).toHaveLength(1);
      expect(String(seen[0])).toContain("md5(slug || 'x')");
      expect(await db.slugs.count()).toBe(3);
    }
  });
});
