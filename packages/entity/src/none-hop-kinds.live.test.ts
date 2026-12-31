// Which columns a `none` hop may compare, over every pair of column kinds: a pair Postgres has no `=`
// for is refused in the plan, on both drivers, and every pair that is taken has one answer from both.
// In memory a pair with no `=` finds no row, so every row had none and a write took them all.
// Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import {
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import { t } from '@ultimat3/schema';
import { boolean, integer, money, text, timestamp, uuid } from './columns';
import { arrayOf, bigint, bytes, date, decimal, json } from './columns-data';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';
import { COLUMN_KINDS } from './types';

const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;

const columns = () => ({
  id: uuid().primaryKey(),
  words: text(),
  flag: boolean(),
  small: integer(),
  large: bigint(),
  rate: decimal({ precision: 10, scale: 2 }),
  at: timestamp(),
  day: date(),
  data: json(t.number),
  blob: bytes(),
  names: arrayOf(text()),
  counts: arrayOf(integer()),
  price: money(),
});

/** Pairs the server compares and the plan refuses: by the session's zone, or a decimal to an integer. */
const REFUSED_ALL_THE_SAME = [
  'at day',
  'day at',
  'small rate',
  'large rate',
  'rate small',
  'rate large',
];

const ID = '00000000-0000-7000-8000-000000000001';
const ROW = {
  id: ID,
  words: '500',
  flag: true,
  small: 500,
  large: '500',
  rate: '500.00',
  at: new Date('2026-01-01T00:00:00.000Z'),
  day: '2026-01-01',
  data: 500,
  blob: new Uint8Array([5]),
  names: ['500'],
  counts: [500],
  price: { minor: 500, currency: 'EUR' },
} as const;

describe.skipIf(!hasPostgres)('live · postgres · the kinds a none hop compares', () => {
  const sources = entity('none_kinds_sources', { columns: columns() });
  const targets = entity('none_kinds_targets', { columns: columns() });
  const memory = database({ sources, targets }, { driver: memoryDriver() });
  const postgres = database({ sources, targets }, { driver: postgresDriver() });
  let client: PostgresClient;
  const drop = async (): Promise<void> => {
    for (const { $table } of [sources, targets]) {
      await client.execute(raw(`drop table if exists "${$table}" cascade`));
    }
  };

  beforeAll(async () => {
    client = postgresClient({ url: adminUrl ?? '' });
    setDbClient(client);
    await drop();
    const migration = generateMigration({
      entities: [sources.$describe(), targets.$describe()],
      name: 'live none kinds',
      now: new Date('2026-12-30T00:00:00.000Z'),
    });
    for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
    for (const db of [memory, postgres]) {
      await db.sources.insert(ROW as never);
      await db.targets.insert(ROW as never);
    }
  });

  afterAll(async () => {
    await drop();
    await client.close();
    setDbClient(undefined);
  });

  const outcome = async (work: () => Promise<number>): Promise<number | string> => {
    try {
      return await work();
    } catch (error) {
      return isUltimateError(error) ? error.code : expect.unreachable(String(error));
    }
  };

  test('every kind a column is declared with is here: `char` is only the currency of an amount', () => {
    const held = new Set<string>(Object.values(sources.$columns).map(({ $meta }) => $meta.kind));
    expect(COLUMN_KINDS.filter((kind) => !held.has(kind))).toEqual(['char']);
  });

  test('refused where the server has no = for the pair, answered alike where it is taken', async () => {
    const typed = await client.query<{ name: string; type: string }>(
      raw(
        `select attname as name, format_type(atttypid, atttypmod) as type from pg_attribute where attrelid = '"${sources.$table}"'::regclass and attnum > 0`,
      ),
    );
    const typeOf = new Map(typed.map(({ name, type }) => [name, type]));
    const comparable = async (left: string, right: string): Promise<boolean> => {
      const [one, other] = [typeOf.get(left), typeOf.get(right)];
      // A whole amount is several columns: none of its name.
      if (one === undefined || other === undefined) return false;
      return client.query(raw(`select null::${one} = null::${other}`)).then(
        () => true,
        () => false,
      );
    };
    const names = Object.keys(sources.$columns);
    const apart: unknown[] = [];
    for (const column of names) {
      for (const target of names) {
        const none = { column, entity: targets.$name, target };
        const [inMemory, onServer] = [memory, postgres].map((db) =>
          outcome(() => db.sources.andWhereNode({ none, where: [] } as never).count()),
        );
        const answers = [await inMemory, await onServer];
        const has = await comparable(column, target);
        const refused = answers.every((each) => each === 'X_ENTITY_PREDICATE_NODE_INVALID');
        const taken = has && !REFUSED_ALL_THE_SAME.includes(`${column} ${target}`);
        // Taken, the one row finds the one it is compared to: none is without.
        const right = taken ? answers.every((each) => each === 0) : refused;
        if (!right) apart.push([column, target, ...answers]);
      }
    }
    expect(apart).toEqual([]);
  });

  // Refused in the plan it would stop an app whose declared kinds differ from its table's.
  test('known gap: a via hop between two kinds is refused by the server alone', async () => {
    const via = { column: 'words', entity: targets.$name, target: 'id' };
    const count = (db: typeof memory) =>
      outcome(() => db.sources.andWhereNode({ via, where: [] } as never).count());
    expect(await count(memory)).toBe(0);
    expect(await count(postgres)).toStartWith('X_DB_');
  });
});

afterAll(() => {
  clearRegistry();
});
