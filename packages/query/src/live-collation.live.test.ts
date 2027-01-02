// The divergence `X_LIVE_ORDER_COLLATION` exists for, shown on a real server: a text column with a
// non-C collation orders `apple, Banana` in SQL while the matcher's code-point order says
// `Banana, apple` — so a live window ordered by it is flagged, and a `collate "C"` column agrees with
// the matcher. The collation is EXPLICIT on each column, so the proof holds on a `C` cluster too.
// Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { clearRegistry, entity, text } from '@ultimat3/entity';
import { SQL } from 'bun';
import { divergentOrderKey } from './live-collation';
import { LIVE_SETUP_MS, LIVE_URL, type LiveDatabase, liveDatabase } from './live-database-fixture';
import { from } from './source';

const TABLE = 'query_live_collation_live';

interface Word {
  readonly id: string;
  readonly word: string;
  readonly code: string;
}

const WORDS: readonly Word[] = [
  { id: '1', word: 'apple', code: 'apple' },
  { id: '2', word: 'Banana', code: 'Banana' },
];

// File scope and unconditional, as `compare-parity.live.test.ts` does it: a hook inside a skipped
// block never runs.
afterAll(() => {
  clearRegistry();
});

describe.skipIf(LIVE_URL === '')('live · postgres · text order under a non-C collation', () => {
  let database: LiveDatabase;
  let sql: SQL;

  beforeAll(async () => {
    entity(TABLE, {
      columns: {
        id: text({ max: 8 }).primaryKey(),
        word: text({ max: 20 }),
        code: text({ max: 20 }).collate('C'),
      },
    });
    database = await liveDatabase('collation');
    sql = new SQL(database.url);
    await sql.unsafe(
      `create table "${TABLE}" ("id" text primary key, "word" text collate "und-x-icu" not null, ` +
        `"code" text collate "C" not null)`,
    );
    for (const row of WORDS) {
      await sql.unsafe(`insert into "${TABLE}" values ($1, $2, $3)`, [row.id, row.word, row.code]);
    }
  }, LIVE_SETUP_MS);

  afterAll(async () => {
    await sql?.close();
    await database?.drop();
  });

  const served = async (column: string): Promise<readonly string[]> =>
    (
      (await sql.unsafe(`select "${column}" from "${TABLE}" order by "${column}" asc`)) as Record<
        string,
        string
      >[]
    ).map((row) => row[column] ?? '');

  test('Postgres and the matcher disagree on a default-collation column, so it is flagged', async () => {
    const builder = from<Word>(TABLE, WORDS).orderBy('word');
    const matched = await builder.execute();
    expect(await served('word')).toEqual(['apple', 'Banana']);
    expect(matched.map((row) => row.word)).toEqual(['Banana', 'apple']);
    expect(divergentOrderKey(builder.shape())).toEqual({
      column: 'word',
      collatable: true,
      declaration: 'text({ max: 20 })',
      alternative: 'code',
    });
  });

  // What `live-range.ts` says of a `gt` on text, and of a scope that asks one.
  test('a range on that column admits other rows in Postgres than in the matcher', async () => {
    const above = async (column: 'word' | 'code') => ({
      postgres: (
        (await sql.unsafe(`select "id" from "${TABLE}" where "${column}" > 'B' order by "id"`)) as {
          id: string;
        }[]
      ).map((row) => row.id),
      matcher: (await from<Word>(TABLE, WORDS).compare(column, '>', 'B').execute()).map(
        (row) => row.id,
      ),
    });
    expect(await above('word')).toEqual({ postgres: ['2'], matcher: ['1', '2'] });
    expect(await above('code')).toEqual({ postgres: ['1', '2'], matcher: ['1', '2'] });
  });

  test('a collate("C") column orders as the matcher does, so it is not', async () => {
    const builder = from<Word>(TABLE, WORDS).orderBy('code');
    const matched = await builder.execute();
    expect(await served('code')).toEqual(matched.map((row) => row.code));
    expect(divergentOrderKey(builder.shape())).toBeUndefined();
  });
});
