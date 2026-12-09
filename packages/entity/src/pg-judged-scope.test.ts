// What a FILTERED write sends on Postgres (embedded PGlite) when the entity declares a rule only the
// app can judge: the count and the savepoint only when the patch sets a column that rule reads, and
// no count when the plan names the whole primary key. The refusal still rolls the write back.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { isUltimateError, subscribe } from '@ultimat3/core';
import {
  generateMigration,
  pgliteClient,
  raw,
  setDbClient,
  statementsOf,
  withTransaction,
} from '@ultimat3/db';
import { integer, text, timestamp, uuid } from './columns';
import { database } from './database';
import { entity } from './entity';
import { invariant } from './invariants';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const ordered = (a: unknown, b: unknown): boolean =>
  typeof a === 'number' && typeof b === 'number' && a <= b;

const things = entity('judged_scope_things', {
  columns: { id: uuid().primaryKey(), kind: text(), a: integer(), b: integer(), label: text() },
  invariants: (c) => [invariant('a_le_b', c.satisfies(ordered, ['a', 'b']))],
});

/** Soft-deleting under a rule that reads no stamp: a delete is an update its rule never sees. */
const kept = entity('judged_scope_kept', {
  columns: {
    id: uuid().primaryKey(),
    a: integer(),
    b: integer(),
    deletedAt: timestamp().nullable(),
  },
  invariants: (c) => [invariant('kept_a_le_b', c.satisfies(ordered, ['a', 'b']))],
});

const ENTITIES = { things, kept };
const client = pgliteClient();
const db = () => database(ENTITIES, { driver: postgresDriver() });
const [ONE, TWO] = ['00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002'];

/** Each statement's verb, upper-cased; a SELECT keeps its next word: `SELECT COUNT(*)`. */
const sent = async (work: () => Promise<unknown>): Promise<string[]> => {
  const seen: string[] = [];
  const off = subscribe('db.statement', ({ payload }) => {
    const [verb = '', next = ''] = payload.text.trim().split(/\s+/);
    const head = verb.toUpperCase();
    seen.push(head === 'SELECT' ? `${head} ${next.toUpperCase()}` : head);
  });
  try {
    await withTransaction(work);
  } finally {
    off();
  }
  return seen;
};

const codeOf = async (work: () => Promise<unknown>): Promise<string> => {
  try {
    await work();
  } catch (error) {
    return isUltimateError(error) ? error.code : String(error);
  }
  return 'resolved';
};

beforeAll(async () => {
  setDbClient(client);
  const migration = generateMigration({
    entities: [things.$describe(), kept.$describe()],
    name: 'judged scope',
    now: new Date('2026-11-30T00:00:00.000Z'),
  });
  for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
}, 30_000);

beforeEach(async () => {
  await client.execute(raw('delete from "judged_scope_things"'));
  await client.execute(raw('delete from "judged_scope_kept"'));
  await db().things.insertAll([
    { id: ONE, kind: 'k', a: 1, b: 5, label: 'one' },
    { id: TWO, kind: 'k', a: 2, b: 5, label: 'two' },
  ]);
});

afterAll(async () => {
  setDbClient(undefined);
  await client.close();
  clearRegistry();
});

describe('a patch that sets no column an app-only rule reads', () => {
  test('a keyed chain updateAll sends the update alone', async () => {
    expect(await sent(() => db().things.where({ id: ONE }).updateAll({ label: 'x' }))).toEqual([
      'BEGIN',
      'UPDATE',
      'COMMIT',
    ]);
    expect((await db().things.where({ id: ONE }).one())?.label).toBe('x');
  });

  test('a filtered chain updateAll sends the update alone, and answers its count', async () => {
    let count = 0;
    const statements = await sent(async () => {
      count = await db().things.where({ kind: 'k' }).updateAll({ label: 'y' });
    });
    expect(statements).toEqual(['BEGIN', 'UPDATE', 'COMMIT']);
    expect(count).toBe(2);
  });

  test('a keyed updateWhereReturning sends the update alone, and answers the row', async () => {
    let labels: string[] = [];
    const statements = await sent(async () => {
      labels = (await db().things.updateWhereReturning({ id: TWO }, { label: 'z' })).map(
        (row) => row.label,
      );
    });
    expect(statements).toEqual(['BEGIN', 'UPDATE', 'COMMIT']);
    expect(labels).toEqual(['z']);
  });

  test('a soft delete whose rule reads no stamp sends the update alone', async () => {
    await db().kept.insert({ id: ONE, a: 1, b: 2, deletedAt: null });
    expect(await sent(() => db().kept.delete(ONE))).toEqual(['BEGIN', 'UPDATE', 'COMMIT']);
    expect(await db().kept.where({ id: ONE }).one()).toBeNull();
  });
});

describe('a patch that sets a column an app-only rule reads', () => {
  test('a keyed write is judged in a savepoint, with no count', async () => {
    expect(await sent(() => db().things.where({ id: ONE }).updateAll({ a: 3 }))).toEqual([
      'BEGIN',
      'SAVEPOINT',
      'UPDATE',
      'RELEASE',
      'COMMIT',
    ]);
    expect((await db().things.where({ id: ONE }).one())?.a).toBe(3);
  });

  test('a keyed updateWhereReturning is judged in a savepoint, with no count', async () => {
    expect(await sent(() => db().things.updateWhereReturning({ id: ONE }, { b: 9 }))).toEqual([
      'BEGIN',
      'SAVEPOINT',
      'UPDATE',
      'RELEASE',
      'COMMIT',
    ]);
  });

  test('a keyed updateWhereReturning breaking the rule is refused, and its row is unchanged', async () => {
    const after = await withTransaction(async () => {
      const code = await codeOf(() => db().things.updateWhereReturning({ id: ONE }, { b: 0 }));
      return { code, row: await db().things.where({ id: ONE }).one() };
    });
    expect(after.code).toBe('X_INVARIANT_VIOLATED');
    expect(after.row?.b).toBe(5);
  });

  test('a filtered write still counts what it matches first', async () => {
    expect(await sent(() => db().things.where({ kind: 'k' }).updateAll({ a: 0 }))).toEqual([
      'BEGIN',
      'SELECT COUNT(*)',
      'SAVEPOINT',
      'UPDATE',
      'RELEASE',
      'COMMIT',
    ]);
  });

  test('a refused keyed row is rolled back to its savepoint, the transaction lives on', async () => {
    const after = await withTransaction(async () => {
      const code = await codeOf(() => db().things.where({ id: ONE }).updateAll({ a: 9 }));
      return { code, row: await db().things.where({ id: ONE }).one() };
    });
    expect(after.code).toBe('X_INVARIANT_VIOLATED');
    expect(after.row?.a).toBe(1);
  });

  test('a refused filtered write rolls back every row it wrote', async () => {
    const after = await withTransaction(async () => {
      const code = await codeOf(() => db().things.where({ kind: 'k' }).updateAll({ b: 1 }));
      return { code, rows: (await db().things.orderBy('id').all()).map((row) => row.b) };
    });
    expect(after.code).toBe('X_INVARIANT_VIOLATED');
    expect(after.rows).toEqual([5, 5]);
  });
});
