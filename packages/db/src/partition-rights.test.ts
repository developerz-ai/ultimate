// Who may execute the partition function before a migration replaces it is who may after its
// rollback: read off the catalog, whatever the older one's text would let one guess. On PGlite.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { generateMigration } from './generate';
import { PARTITION_SIGNATURE, partitionSetupSql } from './partition-function';
import { applyScript, run, securedEvents } from './partition-security-fixture';
import { pgliteClient } from './pglite';
import { APP_ROLE, assumeRole, ensureRowSecurityRoles, MIGRATOR_ROLE } from './row-security-roles';
import { raw } from './sql';

const TENANTS = { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] };
const first = generateMigration({
  entities: [securedEvents],
  name: 'events',
  rowSecurity: TENANTS,
});
const RETIRED = '"ultimate_partitions"(text, text, text, integer, bigint, timestamptz)';
const body = 'returns jsonb language sql as $$ select to_jsonb(6) $$;';
const six = `create or replace function "ultimate_partitions"(parent text, kind text, unit text, ahead integer, keep_ms bigint, instant timestamptz default now()) ${body}`;
const seven = six.replace('now())', 'now(), since timestamptz default null)');

/** The migration `x db gen` writes over what an earlier one wrote. */
const over = (setup: readonly string[], ahead = 2) => {
  const { partition = expect.unreachable('the fixture is partitioned') } = securedEvents;
  return generateMigration({
    entities: [{ ...securedEvents, partition: { ...partition, ahead } }],
    current: { ...first.snapshot, partitionSetup: setup, schemaLocked: true },
    name: 'partitions',
    rowSecurity: TENANTS,
  });
};

describe('embedded · pglite · who may execute the partition function', () => {
  const client = pgliteClient();
  beforeAll(async () => {
    await ensureRowSecurityRoles(client);
    await run(client, 'create role worker', 'create role reader');
    await assumeRole(client, MIGRATOR_ROLE);
    await applyScript(client, first.up);
  }, 60_000);
  afterAll(() => client.close());
  beforeEach(() => run(client, `drop function if exists ${PARTITION_SIGNATURE}, ${RETIRED}`));

  /** Every right on the one function there is, as the catalog has it, and what is said of it. */
  const rights = async (): Promise<unknown> => {
    const rows = await client.query<{ held: readonly string[]; note: string | null }>(
      raw(
        `select array(select case when a.grantee = 0 then 'public' else pg_get_userbyid(a.grantee)::text end || case when a.is_grantable then '*' else '' end
           from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee <> p.proowner order by 1) as held,
           obj_description(p.oid, 'pg_proc') as note
         from pg_proc p where p.proname = 'ultimate_partitions'`,
      ),
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  };

  const closed = (signature: string): readonly string[] => [
    `revoke all on function ${signature} from public`,
    `grant execute on function ${signature} to worker with grant option`,
    `grant execute on function ${signature} to reader`,
  ];
  test.each([
    ['six arguments, closed by hand', six, closed(RETIRED), ['reader', 'worker*']],
    ['six arguments, open to all', six, [], ['public']],
    ['seven arguments, closed by hand', seven, closed(PARTITION_SIGNATURE), ['reader', 'worker*']],
    [
      'seven arguments, open to all and one by name',
      seven,
      [`grant execute on function ${PARTITION_SIGNATURE} to reader`],
      ['public', 'reader'],
    ],
  ])('%s: the rollback gives back what was there, and no more', async (_, older, by, before) => {
    await run(client, older, ...by);
    expect(await rights()).toEqual({ held: before, note: null });
    const step = over([older]);
    await applyScript(client, step.up);
    // By name it stays with the new one too; PUBLIC does not, and who writes to the table has it.
    const named = before.filter((each) => each !== 'public');
    expect(await rights()).toMatchObject({ held: [...named, APP_ROLE] });
    await applyScript(client, step.down);
    expect(await rights()).toEqual({ held: before, note: null });
  });

  test('of two such migrations each gives back its own', async () => {
    await run(client, six, ...closed(RETIRED));
    const next = over([six]);
    await applyScript(client, next.up);
    await run(client, `revoke execute on function ${PARTITION_SIGNATURE} from reader`);
    const between = await rights();
    const last = over(partitionSetupSql([]), 5);
    await applyScript(client, last.up);
    await run(client, 'reset role', 'drop owned by reader', 'drop role reader');
    await run(client, 'create role reader');
    await assumeRole(client, MIGRATOR_ROLE);
    await applyScript(client, last.down);
    expect(await rights()).toEqual(between);
    await applyScript(client, next.down);
    // A role that is gone by then gets nothing, and neither does another one of its name.
    expect(await rights()).toEqual({ held: ['worker*'], note: null });
  });
});
