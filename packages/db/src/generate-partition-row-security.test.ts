// A partition of a tenant table, and the serving role that owns nothing: no partition named by
// itself shows a row, from the migration on, and the role creates the next one. An owner's policies
// of their own on the partitions stay.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { generateMigration } from './generate';
import { monthPartition, partitionedEvents, partitionsOf } from './generate-partition-fixture';
import { maintainPartitions } from './generate-partition-run';
import { applyScript, run, serverNow } from './partition-security-fixture';
import { partitionSetupIn } from './partition-written';
import { type PgliteClient, pgliteClient } from './pglite';
import { MINE, OTHER } from './row-security-escape-fixture';
import { APP_ROLE, assumeRole, ensureRowSecurityRoles, MIGRATOR_ROLE } from './row-security-roles';
import { raw } from './sql';
import { withTransaction } from './transaction';

const PGLITE_BOOT_MS = 60_000;
/** What an owner may have run by hand: the parent's policy on every partition that lacks it. */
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
  let client: PgliteClient;
  const plain = partitionedEvents('events');
  const kind = plain.columns.find((column) => column.column === 'kind');
  if (kind === undefined) expect.unreachable('the fixture declares no kind column');
  const events = {
    ...plain,
    columns: [...plain.columns, { ...kind, property: 'orgId', column: 'org_id', kind: 'uuid' }],
  };
  const migration = generateMigration({
    entities: [events],
    name: 'events',
    rowSecurity: { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] },
  });
  let now: Date;
  let thisMonth: string;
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

  beforeEach(async () => {
    client = pgliteClient();
    await ensureRowSecurityRoles(client);
    await assumeRole(client, MIGRATOR_ROLE);
    await applyScript(client, migration.up);
    // Partition DDL uses the server's clock, even if another test freezes the JS clock.
    now = await serverNow(client);
    thisMonth = monthPartition('events', now, 0);
    await run(
      client,
      `insert into events (id, at, kind, org_id) values
        (gen_random_uuid(), '${now.toISOString()}', 'k', '${MINE}'),
        (gen_random_uuid(), '${now.toISOString()}', 'k', '${OTHER}')`,
    );
  }, PGLITE_BOOT_MS);
  afterEach(() => client.close(), PGLITE_BOOT_MS);

  test('named itself it shows no tenant, where the table shows one', async () => {
    expect(await tenantsSeen('events')).toEqual([MINE]);
    expect(await tenantsSeen(thisMonth)).toEqual([]);
  });

  test('a table that had its partitions before the flag has them closed by the same migration', async () => {
    const table = 'visits';
    const visits = { ...events, name: table, table, indexes: [] };
    const step = (after: typeof migration, tenants: readonly string[]) =>
      generateMigration({
        entities: [events, visits],
        current: { ...after.snapshot, partitionSetup: partitionSetupIn([after]) },
        name: table,
        rowSecurity: {
          enabled: true,
          tenants: tenants.map((t) => ({ table: t, column: 'org_id' })),
        },
      });
    const before = step(migration, ['events']);
    const { up } = step(before, ['events', table]);
    await assumeRole(client, MIGRATOR_ROLE);
    await applyScript(client, before.up);
    const at = await serverNow(client);
    await run(
      client,
      `insert into visits (id, at, kind, org_id) values (gen_random_uuid(), '${at.toISOString()}', 'k', '${OTHER}')`,
    );
    const part = monthPartition(table, at, 0);
    expect(await tenantsSeen(part)).toEqual([OTHER]);
    await assumeRole(client, MIGRATOR_ROLE);
    await applyScript(client, up);
    expect(await tenantsSeen(part)).toEqual([]);
    expect(await tenantsSeen(table)).toEqual([]);
  });

  test('the serving role creates the next one, and nothing of its own', async () => {
    const later = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 6, 15));
    const next = [1, 2].map((months) => monthPartition('events', now, months));
    await assumeRole(client, MIGRATOR_ROLE);
    await run(client, ...next.map((part) => `drop table "${part}"`));
    await assumeRole(client, APP_ROLE);
    // The two that are due today, whatever its clock says.
    expect((await maintainPartitions(client, events, later)).created).toEqual(next);
    expect(await tenantsSeen(thisMonth)).toEqual([]);
    expect(await tenantsSeen('events')).toEqual([MINE]);
    // What it may do through the function it still may not do itself.
    await assumeRole(client, APP_ROLE);
    for (const own of ['create table mine (id int)', `drop table "${next[0]}"`]) {
      await expect(client.execute(raw(own))).rejects.toMatchObject({ meta: { sqlState: '42501' } });
    }
  });

  test('the owner`s statement still applies: each partition shows the tenant its own rows', async () => {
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
