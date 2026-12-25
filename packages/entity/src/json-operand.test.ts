// `eq`, `neq` and `in` on a `json()` column: one meaning on the memory driver and on Postgres. An
// object was `X_SQL_UNSAFE` there and no row here, a number or an array a failed statement there.
// `json-operand.live.test.ts` runs the same table through the production client.

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { generateMigration, pgliteClient, raw, setDbClient, statementsOf } from '@ultimat3/db';
import { type Database, type Driver, database, memoryDriver } from './database';
import type { EntityError } from './errors';
import { resetJsonTextNotices } from './json-operand';
import { docs, EQUAL, HELD, idOf, NOT_EQUAL, seedDocs } from './json-operand-fixture';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const PGLITE_BOOT_MS = 30_000;

const client = pgliteClient();

beforeAll(async () => {
  setDbClient(client);
  const migration = generateMigration({
    entities: [docs.$describe()],
    name: 'json operand',
    now: new Date('2026-12-25T00:00:00.000Z'),
  });
  for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
}, PGLITE_BOOT_MS);

afterAll(async () => {
  setDbClient(undefined);
  await client.close();
  clearRegistry();
});

const drivers: readonly (readonly [string, () => Driver])[] = [
  ['memory', () => memoryDriver()],
  ['postgres (embedded)', () => postgresDriver()],
];

describe.each(drivers)('a json() column compared as a value, on %s', (_name, open) => {
  let db: Database<{ docs: typeof docs }>;

  beforeAll(async () => {
    await client.execute(raw('truncate "json_operand_docs"'));
    db = database({ docs }, { driver: open() });
    await seedDocs(db);
  });

  afterEach(() => resetJsonTextNotices());

  const labels = async (column: 'data' | 'note', op: 'eq' | 'neq' | 'in', value: unknown) =>
    (await db.docs.andWhere(column, op, value).all()).map((row) => row.label).sort();

  test.each(EQUAL)('eq and in find %p, neq every other row', async (asked, found) => {
    expect(await labels('data', 'eq', asked)).toEqual([...found].sort());
    expect(await labels('data', 'in', [asked])).toEqual([...found].sort());
    const others = HELD.map(([label]) => label).filter((label) => !found.includes(label));
    expect(await labels('data', 'neq', asked)).toEqual(others.sort());
  });

  test.each(NOT_EQUAL)('%p is another value than every row holds', async (asked) => {
    expect(await labels('data', 'eq', asked)).toEqual([]);
    expect(await labels('data', 'neq', asked)).toHaveLength(HELD.length);
  });

  test('an in list takes values of every shape, and an empty one no row', async () => {
    expect(await labels('data', 'in', [{ a: 1 }, [1, 2], 'draft', 5, true])).toEqual([
      'array',
      'number',
      'object',
      'text',
      'true',
    ]);
    expect(await labels('data', 'in', [])).toEqual([]);
  });

  test('null stays SQL NULL: found by eq and in, excepted by neq, equal to no JSON value', async () => {
    expect(await labels('note', 'eq', null)).toHaveLength(HELD.length - 1);
    expect(await labels('note', 'in', [null, { n: 1 }])).toHaveLength(HELD.length);
    expect(await labels('note', 'neq', null)).toEqual(['object']);
    // An operand nobody set is a NULL parameter, as on every other kind: equal to nothing.
    expect(await labels('note', 'eq', undefined)).toEqual([]);
    expect(await labels('note', 'neq', undefined)).toEqual(['object']);
    // A NULL is distinct from a value, so `neq` answers it.
    expect(await labels('note', 'neq', { n: 1 })).toHaveLength(HELD.length - 1);
  });

  test('a filter, a count and a filtered write read the same rows', async () => {
    expect(await db.docs.where({ data: { a: 1 } }).count()).toBe(1);
    expect(await db.docs.andWhere('data', 'eq', { a: 1 }).updateAll({ label: 'object' })).toBe(1);
    expect((await db.docs.where({ data: { a: 1 } }).one())?.id).toBe(idOf(0));
  });

  test('JSON text handed as a string still finds the value it spells, and says it once', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(await labels('data', 'eq', JSON.stringify({ a: 1 }))).toEqual(['object']);
      expect(await labels('data', 'eq', '"draft"')).toEqual(['text']);
      // `"5"` is a string a row may hold and the text of a number another one does: both.
      expect(await labels('data', 'in', ['5'])).toEqual(['digits', 'number']);
      expect(await labels('data', 'neq', '5')).toHaveLength(HELD.length - 2);
      // The one way to ask for the JSON `null` of a NOT NULL column.
      expect(await labels('data', 'eq', 'null')).toEqual(['null']);
      const said = warn.mock.calls.filter(([message]) => message === 'entity.json.text_operand');
      expect(said).toHaveLength(1);
      expect(said[0]?.[1]).toMatchObject({ column: 'json_operand_docs.data' });
    } finally {
      warn.mockRestore();
    }
  });

  test('a string that is no JSON text is only itself, and says nothing', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(await labels('data', 'eq', 'draft')).toEqual(['text']);
      expect(await labels('data', 'eq', '{"a":')).toEqual([]);
      expect(warn.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;
  test.each([
    ['a bigint', 5n],
    ['a bigint inside', { a: 5n }],
    ['a function', () => 1],
    ['a cycle', cycle],
    ['a NUL', 'a\u0000b'],
    ['a NUL in a key', { 'a\u0000': 1 }],
    ['half an emoji', ['\ud83d']],
  ])('%s is refused: no jsonb value holds it', async (_case, value) => {
    for (const op of ['eq', 'neq', 'in'] as const) {
      const refusal = (await labels('data', op, op === 'in' ? [value] : value).catch(
        (error: unknown) => error,
      )) as EntityError;
      expect(refusal.code).toBe('X_INVARIANT_VIOLATED');
      expect(refusal.fix).toContain(`.andWhere("data", '${op}'`);
    }
  });
});
