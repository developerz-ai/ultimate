// KNOWN GAP, pinned (`wiki/Known-Gaps.md`): a partition of a tenant table has no policy of its own,
// so a statement that names the partition reads every tenant, and the serving role cannot create
// the next ones. And the statement an owner can run meanwhile. The day `x db gen` closes either, the
// test saying so goes red: turn it round and close the row.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateMigration } from './generate';
import { monthPartition, partitionedEvents, partitionsOf } from './generate-partition-fixture';
import { maintainPartitions } from './generate-partition-run';
import { pgliteClient } from './pglite';
import { MINE, OTHER } from './row-security-escape-fixture';
import { APP_ROLE, assumeRole, ensureRowSecurityRoles, MIGRATOR_ROLE } from './row-security-roles';
import { raw } from './sql';
import { statementsOf } from './statement-split';
import { withTransaction } from './transaction';

const PGLITE_BOOT_MS = 60_000;
/** The row's statement, word for word: the parent's policy on every partition that lacks it. */
const OWNER_STATEMENT = `do $$ declare part text; rule text; begin
  for part, rule in select t.relid::regclass::text, pg_get_expr(p.polqual, p.polrelid)
    from pg_policy p join pg_partitioned_table r on r.partrelid = p.polrelid
    cross join lateral pg_partition_tree(p.polrelid) t
    where p.polname = 'ultimate_tenant' and t.relid <> p.polrelid and not exists
      (select from pg_policy o where o.polrelid = t.relid and o.polname = p.polname)
  loop
    execute format('alter table %s enable row level security', part);
    execute format('alter table %s force row level security', part);
    execute format('create policy "ultimate_tenant" on %s using (%s) with check (%s)', part, rule, rule);
  end loop; end $$;`;

describe('a partition of a tenant table', () => {
  const client = pgliteClient();
  const plain = partitionedEvents('events');
  const kind = plain.columns.find((column) => column.column === 'kind');
  if (kind === undefined) expect.unreachable('the fixture declares no kind column');
  const events = {
    ...plain,
    columns: [...plain.columns, { ...kind, property: 'orgId', column: 'org_id', kind: 'uuid' }],
  };
  const now = new Date();
  const thisMonth = monthPartition('events', now, 0);
  const tenantsSeen = async (table: string): Promise<readonly unknown[]> => {
    await assumeRole(client, APP_ROLE);
    const rows = await withTransaction(
      async (tx) => {
        await tx.query(raw(`select set_config('x.tenant', '${MINE}', true)`));
        return tx.query<{ org_id: string }>(raw(`select org_id from "${table}" order by org_id`));
      },
      { client },
    );
    return rows.map((row) => row.org_id);
  };

  beforeAll(async () => {
    await ensureRowSecurityRoles(client);
    await assumeRole(client, MIGRATOR_ROLE);
    const migration = generateMigration({
      entities: [events],
      name: 'events',
      rowSecurity: { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] },
    });
    for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
    for (const tenant of [MINE, OTHER]) {
      await client.execute(
        raw(
          `insert into events (id, at, kind, org_id) values (gen_random_uuid(), now(), 'k', '${tenant}')`,
        ),
      );
    }
  }, PGLITE_BOOT_MS);
  afterAll(() => client.close());

  test('GAP: named itself it shows every tenant, where the table shows one', async () => {
    expect(await tenantsSeen('events')).toEqual([MINE]);
    expect(await tenantsSeen(thisMonth)).toEqual([MINE, OTHER]);
  });

  test('GAP: the serving role cannot create the next one, the migrator can', async () => {
    const later = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 6, 15));
    await assumeRole(client, APP_ROLE);
    await expect(maintainPartitions(client, events, later)).rejects.toThrow('permission denied');
    await assumeRole(client, MIGRATOR_ROLE);
    expect((await maintainPartitions(client, events, later)).created).not.toEqual([]);
  });

  test('the owner`s statement closes the first: each partition shows the tenant its own rows', async () => {
    await assumeRole(client, MIGRATOR_ROLE);
    // Twice: it is run again whenever partitions were created, and skips those that have the policy.
    await client.execute(raw(OWNER_STATEMENT));
    await client.execute(raw(OWNER_STATEMENT));
    expect(await tenantsSeen(thisMonth)).toEqual([MINE]);
    expect(await tenantsSeen('events')).toEqual([MINE]);
    // Retention still detaches and drops them.
    await assumeRole(client, MIGRATOR_ROLE);
    const partition = {
      column: 'at',
      interval: 'month',
      ahead: 2,
      retain: { after: '1d', afterMs: 86_400_000 },
    } as const;
    const muchLater = new Date(Date.UTC(now.getUTCFullYear() + 1, now.getUTCMonth(), 15));
    const swept = await maintainPartitions(client, { ...events, partition }, muchLater);
    expect(swept.dropped).toContain(thisMonth);
    expect(await partitionsOf(client, 'events')).not.toContain(thisMonth);
  });
});
