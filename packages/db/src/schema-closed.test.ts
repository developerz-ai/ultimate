// The block that closes a schema is sent ahead of its migration, and nothing else of it is: known by
// what the statement is, never by what is written in one.

import { afterAll, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { type PgliteDriver, pgliteClient } from './pglite';
import { SCHEMA_LOCKDOWN, SCHEMA_LOCKDOWN_SQL } from './row-security';
import { schemaLockedIn } from './row-security-written';
import { closeSchemaFirst } from './schema-closed';
import { raw } from './sql';
import { ungeneratableStatements } from './ungeneratable';

const LABEL = `<<"${SCHEMA_LOCKDOWN}">>`;
/** Each holds the label, and is no lockdown. */
const OTHERS = [
  `insert into notes values ('${LABEL}')`,
  `-- ${LABEL}\ninsert into notes values ('a')`,
  `/* do $schema$\n${LABEL} */ insert into notes values ('b')`,
  `do $schema$ begin insert into notes values ('${LABEL}'); end $schema$`,
  `do $notes$ -- ${LABEL}\nbegin insert into notes values ('c'); end $notes$`,
];

describe('embedded · pglite · the block that closes a schema', () => {
  const client = pgliteClient();
  afterAll(() => client.close());
  const closed = (up: string): Promise<void> =>
    closeSchemaFirst(client, { id: '1_notes', up, lockTimeoutMs: 1000 });
  const mayCreate = (): Promise<unknown> =>
    client.one(raw(`select has_schema_privilege('anybody', 'public', 'CREATE') as may`));

  test('a statement that only holds its label is left where it stands', async () => {
    await client.execute(raw('create table if not exists notes (text text)'));
    await closed(OTHERS.map((each) => `${each};`).join('\n'));
    expect(await client.query(raw('select * from notes'))).toEqual([]);
    for (const each of OTHERS) {
      expect(schemaLockedIn([{ up: SCHEMA_LOCKDOWN_SQL }, { up: `${each};` }])).toBe(true);
      expect(ungeneratableStatements(`${each};`)).toHaveLength(1);
    }
  }, 30_000);

  test('a prepared transaction ends it, by its name: no session is left to wait for', async () => {
    const params = [...PGlite.defaultStartParams, '-c', 'max_prepared_transactions=2'];
    const other = pgliteClient({ driver: new PGlite({ startParams: params }) as PgliteDriver });
    const close = (): Promise<void> =>
      closeSchemaFirst(other, { id: '1_notes', up: SCHEMA_LOCKDOWN_SQL, lockTimeoutMs: 1000 });
    try {
      for (const statement of [
        'create role x_app',
        'grant create on schema public to x_app',
        'set role x_app',
        'begin',
        `create function planted() returns int language sql as 'select 1'`,
        `prepare transaction 'it''s mine'`,
        'reset role',
      ]) {
        await other.execute(raw(statement));
      }
      await expect(close()).rejects.toMatchObject({
        code: 'X_DB_LOCK_TIMEOUT',
        cause: expect.stringContaining(`the prepared transaction 'it''s mine' may have made`),
      });
      await other.execute(raw(`rollback prepared 'it''s mine'`));
      await close();
    } finally {
      await other.close();
    }
  }, 30_000);

  test('the block itself is sent, whatever stands before it', async () => {
    await client.execute(raw('create role anybody'));
    await client.execute(raw('grant create on schema public to public'));
    expect(await mayCreate()).toEqual({ may: true });
    await closed(`${OTHERS[0]};\n-- closes it\n${SCHEMA_LOCKDOWN_SQL}`);
    expect(await mayCreate()).toEqual({ may: false });
    expect(await client.query(raw('select * from notes'))).toEqual([]);
  }, 30_000);
});
