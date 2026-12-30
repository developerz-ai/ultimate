// The generated cases of a `none` hop's guard on a real server AND memory: one answer to every read,
// one to every write, the same rows left after it. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import {
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import { database, memoryDriver } from './database';
import { CASES, type NoneBlindDb, noneBlindEntities, seed } from './none-blind-fixture';
import { SLIPS, seedWorld, TREES, WORLD_POSTS } from './none-blind-tree-fixture';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;

describe.skipIf(!hasPostgres)('live · postgres · a none hop that can find no row', () => {
  let client: PostgresClient;
  const { posts, likes } = noneBlindEntities();
  const memory = database({ posts, likes }, { driver: memoryDriver() });
  const postgres = database({ posts, likes }, { driver: postgresDriver() });
  const drop = async (): Promise<void> => {
    for (const { $table } of [likes, posts]) {
      await client.execute(raw(`drop table if exists "${$table}" cascade`));
    }
  };

  beforeAll(async () => {
    client = postgresClient({ url: adminUrl ?? '' });
    setDbClient(client);
    await drop();
    const migration = generateMigration({
      entities: [posts.$describe(), likes.$describe()],
      name: 'live none blind',
      now: new Date('2026-12-30T00:00:00.000Z'),
    });
    for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
  });

  beforeEach(async () => {
    await seed(memory);
    await seed(postgres);
  });

  afterAll(async () => {
    await drop();
    await client.close();
    setDbClient(undefined);
  });

  /** The count, or the refusal's code: `andWhereNode` refuses before there is a promise. */
  const outcome = async (work: () => Promise<number>): Promise<number | string> => {
    try {
      return await work();
    } catch (error) {
      return isUltimateError(error) ? error.code : expect.unreachable(String(error));
    }
  };

  const answers = async (db: NoneBlindDb, node: never) => {
    const chain = () => db.posts.andWhereNode(node);
    const read = await outcome(() => chain().count());
    const written = await outcome(() => chain().deleteAll());
    const left = await db.posts.orderBy('id').limit(10).all();
    return { read, written, left: left.map((row) => row.title) };
  };

  test.each(CASES.map((one) => [one.name, one] as const))('%s', async (_name, one) => {
    const onPostgres = await answers(postgres, one.node);
    expect(onPostgres).toEqual(await answers(memory, one.node));
    if (one.read === undefined) expect(onPostgres.read).toBeNumber();
    else expect(onPostgres.read).toBe(one.read);
    // A write that is taken reaches the very rows the read counted.
    expect(onPostgres.written).toBe(one.write ?? onPostgres.read);
  });

  test('every tree of hops is read alike, at every depth a plan takes', async () => {
    await seedWorld(memory);
    await seedWorld(postgres);
    const apart: string[] = [];
    for (const tree of TREES) {
      for (const { name, slip, meant } of SLIPS.slice(0, 2)) {
        for (const leaf of [slip, meant]) {
          const read = async (db: NoneBlindDb): Promise<string> => {
            const rows = await db.posts
              .andWhereNode(tree.at(leaf[tree.on]) as never)
              .orderBy('id')
              .limit(WORLD_POSTS)
              .all();
            return rows.map((row) => row.id).join();
          };
          if ((await read(postgres)) !== (await read(memory))) apart.push(`${name}: ${tree.name}`);
        }
      }
    }
    expect(apart).toEqual([]);
  }, 60_000);
});

afterAll(() => {
  clearRegistry();
});
