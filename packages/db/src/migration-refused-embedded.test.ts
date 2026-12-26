// A hand-written migration the server refuses: the refusal names the file that holds the statement.
// It quoted the statement alone, with several migrations pending on a fresh checkout, and a table
// the script misspelt was answered `x db gen`, which leaves that script as it is.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { DbError } from './errors';
import { migrate } from './migrate';
import { type PgliteClient, pgliteClient } from './pglite';
import { sqlState } from './sqlstate';

let client: PgliteClient;

/** The first boot of the embedded database is not a test's own time: 6 s on a loaded CI runner. */
const PGLITE_BOOT_MS = 30_000;

beforeAll(async () => {
  client = pgliteClient();
  await client.ping();
}, PGLITE_BOOT_MS);
afterAll(() => client.close());

const refusal = async (id: string, up: string): Promise<DbError> => {
  try {
    await migrate({ migrations: [{ id, name: 'bad', up, down: '' }], appVersion: 'test', client });
  } catch (error) {
    return error as DbError;
  }
  return expect.unreachable('the migration was applied');
};

describe('a statement the server refuses is told at the migration that holds it', () => {
  test.each([
    [
      '20270101000000_typo',
      'alter tabel posts\n  add note text;',
      '42601',
      'X_DB_STATEMENT_FAILED',
    ],
    ['20270101000001_gone', 'alter table pots add note text;', '42P01', 'X_DB_SCHEMA_STALE'],
  ])('%s, in a transaction and outside one', async (id, script, state, code) => {
    for (const head of ['', '-- transaction: false\n']) {
      const error = await refusal(id, `${head}select 1;\n-- the note\n${script}`);
      expect([error.code, error.fix]).toEqual([
        code,
        `edit packages/db/migrations/${id}.sql:${head === '' ? 3 : 4} — correct the statement the cause quotes; then: x db migrate`,
      ]);
      expect(error.cause).toStartWith(`migration "${id}": [SQLSTATE ${state}]`);
      expect(error.cause).toEndWith(`— statement: ${script.slice(0, -1).replace(/\s+/g, ' ')}`);
      expect(sqlState(error)).toBe(state);
    }
  });

  test('what the server says to do about it is told as well', async () => {
    const error = await refusal(
      '20270101000002_hinted',
      `do $$ begin raise exception 'not now' using hint = 'run this first'; end $$;`,
    );
    expect(error.cause).toContain('not now');
    expect(error.cause).toEndWith('— hint: run this first');
  });

  test('a statement the file holds twice is told at the line that failed', async () => {
    const pair = 'create table twice (id int);\ndrop table twice;\n';
    for (const [at, head] of ['', '-- transaction: false\n'].entries()) {
      const error = await refusal(
        `2027010100000${3 + at}_twice`,
        `${head}${pair}${pair}drop table twice;`,
      );
      expect(error.fix).toContain(`_twice.sql:${5 + at} `);
    }
  });

  test('a refusal of the rows, not of the script, keeps the fix written for it', async () => {
    const error = await refusal(
      '20270101000002_rows',
      `create table t (slug text); insert into t select 'a' from generate_series(1, 2); alter table t add unique (slug);`,
    );
    expect(error.fix).not.toContain('edit packages/db/migrations');
    expect(sqlState(error)).toBe('23505');
  });
});
