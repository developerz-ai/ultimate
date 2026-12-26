// The block that closes a schema is sent ahead of its migration, and nothing else of it is: known by
// what the statement is, never by what is written in one.

import { afterAll, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { psqlCommand } from './dependent-view';
import { DbError } from './errors';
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

  test('one that is prepared while it waits ends it, by its name and with the two ways to end that', async () => {
    const engine = new PGlite({
      startParams: [...PGlite.defaultStartParams, '-c', 'max_prepared_transactions=2'],
    });
    const other = pgliteClient({ driver: engine as PgliteDriver });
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
    // The engine has one session, so the other's part is played: open, till it is asked about again.
    let over = false;
    const query = engine.query.bind(engine) as PgliteDriver['query'];
    const played: PgliteDriver['query'] = async (text, values) => {
      if (text.includes('pg_stat_activity')) return { rows: [{ at: '9/9', who: 'x_app (pid 9)' }] };
      if (text.includes('virtualtransaction = any')) over = true;
      if (text.includes('pg_prepared_xacts') && !over) return { rows: [] };
      return query(text, values);
    };
    Object.assign(engine, { query: played });
    const up = SCHEMA_LOCKDOWN_SQL;
    const refusal = await closeSchemaFirst(other, { id: '1_notes', up, lockTimeoutMs: 1000 }).catch(
      (error: unknown) => error,
    );
    if (!(refusal instanceof DbError)) return expect.unreachable('it was not refused');
    // Not the code of a wait that a retry may end.
    expect(refusal.code).toBe('X_DB_ROW_SECURITY_BYPASSED');
    expect(refusal.cause).toContain(`the prepared transaction 'it''s mine' may have made`);
    expect(refusal.fix).toStartWith(psqlCommand(`commit prepared 'it''s mine'`));
    expect(refusal.fix).toContain(psqlCommand(`rollback prepared 'it''s mine'`));
    await other.execute(raw(`rollback prepared 'it''s mine'`));
    await closeSchemaFirst(other, { id: '1_notes', up, lockTimeoutMs: 1000 });
    await other.close();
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
