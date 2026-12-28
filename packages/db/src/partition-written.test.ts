// An app whose migration holds an older release's partition function: `x db gen` writes today's in a
// migration of its own, once, and touches no shipped one; until it has been applied the serving
// role's run names that command. The older text is the one the reference app's migration shipped.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner, and the shipped migration is found relative to this file.
import { join } from 'node:path';
import type { DbClient } from './client';
import { declaredSchema } from './drift';
import type { EntityDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { generateMigration } from './generate';
import { monthPartition } from './generate-partition-fixture';
import { maintainPartitions } from './generate-partition-run';
import type { SchemaDescription } from './introspect';
import type { Migration } from './migrate';
import { PARTITION_HERE_SQL, PARTITION_SIGNATURE, partitionSetupSql } from './partition-function';
import { applyScript, run, securedEvents, serverNow } from './partition-security-fixture';
import { partitionSetupIn } from './partition-written';
import { pgliteClient } from './pglite';
import { APP_ROLE, assumeRole, ensureRowSecurityRoles, MIGRATOR_ROLE } from './row-security-roles';
import { sidecarHash, snapshotChange, snapshotStates } from './snapshot-change';
import { raw } from './sql';
import { statementsOf } from './statement-split';
import { ungeneratableStatements } from './ungeneratable';

const PGLITE_BOOT_MS = 60_000;
const SHIPPED = join(
  import.meta.dir,
  '../../../examples/dummy/packages/db/migrations/20261110195624_quota_alerts_partitioned_and_member_phone.sql',
);
const TENANTS = { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] };
const first = generateMigration({
  entities: [securedEvents],
  name: 'events',
  rowSecurity: TENANTS,
});
/** `x db gen` over what `migrations` wrote, as `declaredSchema` hands it over. */
const again = (setup: readonly string[] | undefined, entity = securedEvents) => {
  const current = { ...first.snapshot, partitionSetup: setup, schemaLocked: true as const };
  return generateMigration({
    entities: [entity],
    current,
    name: 'partitions',
    rowSecurity: TENANTS,
  });
};
/** What an earlier release wrote for the same entity: its own function, and no lockdown of it. */
const earlier = async (): Promise<string> => {
  const [fn = '', lockdown = ''] = partitionSetupIn([{ up: first.up }]) ?? [];
  const shipped = statementsOf(await Bun.file(SHIPPED).text()).find((each) =>
    each.startsWith('create or replace function "ultimate_partitions"('),
  );
  return first.up
    .replace(fn, () => `${shipped ?? expect.unreachable('it holds no partition function')};`)
    .replace(lockdown, '')
    .replaceAll('select "ultimate_maintain_partitions"(', 'select "ultimate_partitions"(');
};

describe('partitionSetupIn', () => {
  test('the function and its lockdown are read back as written, so nothing is written twice', () => {
    const setup = partitionSetupIn([{ up: first.up }]);
    expect(setup).toHaveLength(2);
    expect(again(setup).up).toBe('');
    // A checkout with the other line ending holds the same function.
    expect(again(partitionSetupIn([{ up: first.up.replaceAll('\n', '\r\n') }])).up).toBe('');
  });

  test('`x db gen` reads it through `declaredSchema`: an older one is replaced once', async () => {
    const shipped = { ...first, up: await earlier() };
    const gen = (...migrations: readonly (typeof first)[]) =>
      generateMigration({
        entities: [securedEvents],
        current: declaredSchema(migrations) ?? { tables: [] },
        name: 'partitions',
        now: new Date('2100-01-01T00:00:00.000Z'),
        rowSecurity: TENANTS,
      });
    const step = gen(shipped);
    expect(step.up).toContain('security definer');
    expect(step.up).not.toContain('create table "');
    expect(gen(shipped, step).up).toBe('');
  });

  test('over sidecars that hold only a change, it is still written once and never lost', async () => {
    const notes = { ...securedEvents, name: 'notes', table: 'notes', partition: undefined };
    // The chain as `x db gen` leaves it: a whole schema, then each migration's change alone.
    const chain: { readonly id: string; readonly up: string; readonly json: unknown }[] = [
      { id: '1_events', up: await earlier(), json: first.snapshot },
    ];
    const loaded = (): readonly Migration[] => {
      const states = snapshotStates(chain);
      return chain.map(({ id, up }) => ({
        id,
        name: id,
        up,
        down: '',
        snapshot: states.get(id)?.snapshot,
      }));
    };
    const gen = (id: string, entities: readonly EntityDescriptionLike[]): string => {
      const current = declaredSchema(loaded());
      const parent = chain.at(-1);
      if (current === undefined || parent === undefined) {
        return expect.unreachable('the chain has no state');
      }
      const next = generateMigration({ entities, current, name: id, rowSecurity: TENANTS });
      const base = { after: parent.id, base: sidecarHash(parent.json) };
      const json: unknown = JSON.parse(
        JSON.stringify(snapshotChange(current, next.snapshot, base)),
      );
      if (next.up !== '') chain.push({ id, up: next.up, json });
      return next.up;
    };
    // A table beside it, and the outdated function with it: one migration.
    const second = gen('2_notes', [securedEvents, notes]);
    expect(second).toContain('create table "notes"');
    expect(second).toContain('security definer');
    // Only the function: its sidecar changes no table at all.
    const { partition } = securedEvents;
    if (partition === undefined) return expect.unreachable('the fixture is partitioned');
    const ahead = { ...securedEvents, partition: { ...partition, ahead: 6 } };
    expect(gen('3_ahead', [ahead, notes])).toContain('"ahead":6');
    expect(chain.at(-1)?.json).toMatchObject({ after: '2_notes', changed: [] });
    // And a change that says nothing of partitions, after it.
    expect(gen('4_drop_nothing', [ahead, notes])).toBe('');
    const labels = { ...notes, name: 'labels', table: 'labels' };
    expect(gen('4_labels', [ahead, notes, labels])).not.toContain('_partitions');
    expect(gen('5_again', [ahead, notes, labels])).toBe('');
    expect(chain).toHaveLength(4);
  });

  test('the last one `x db gen` wrote counts, and one of another name or another hand does not', () => {
    const later = first.up.replaceAll('"ahead":2', '"ahead":5');
    expect(partitionSetupIn([{ up: first.up }, { up: `-- mine\n${later}` }])?.[0]).toContain(
      '"ahead":5',
    );
    const setup = partitionSetupIn([{ up: first.up }]);
    for (const other of [
      `-- ${PARTITION_SIGNATURE}\nselect 1;`,
      'CREATE FUNCTION public.ultimate_maintain_partitions(a int) returns int as $$ $$;',
      'create or replace function "ultimate_maintain_partitions"(a int) returns int as $$ $$;',
      'drop function "ULTIMATE_MAINTAIN_PARTITIONS"(text);',
      // An overload is another function, and so is one with a type of its own.
      'drop routine other(int, text), ultimate_maintain_partitions(text, text);',
      `drop function ${PARTITION_SIGNATURE.replace('(text', '(audit.text')};`,
      // What an earlier release wrote, and what drops it.
      'create or replace function "ultimate_partitions"(parent text) returns int as $$ $$;',
      'drop function if exists "ultimate_partitions";',
    ]) {
      expect(partitionSetupIn([{ up: other }])).toBeUndefined();
      expect(partitionSetupIn([{ up: first.up }, { up: other }])).toEqual(setup);
    }
  });

  test.each([
    `drop function if exists ${PARTITION_SIGNATURE};`,
    // In whatever schema: nothing tracks where it is, and written once more it is the same one.
    `drop function "App" . ${PARTITION_SIGNATURE};`,
    'DROP\nFUNCTION public.Ultimate_Maintain_Partitions CASCADE;',
    // One statement drops several, and an overload of the name before it is not the one looked for.
    `drop function "ultimate_maintain_partitions"(text, text, text, integer, bigint, timestamptz), ${PARTITION_SIGNATURE};`,
    `drop routine other(int, text), "public" . ${PARTITION_SIGNATURE.replace('timestamptz', 'timestamp with time zone')} restrict;`,
  ])('dropped by a migration it is written again, and `down` drops it: %s', (up) => {
    const setup = partitionSetupIn([{ up: first.up }, { up }]);
    expect(setup).toEqual([]);
    const step = again(setup);
    expect(partitionSetupIn([step])).toEqual(partitionSetupIn([first]));
    expect(step.down).toBe(`drop function if exists ${PARTITION_SIGNATURE};`);
    // Unless nothing is left for it to maintain.
    const {
      partitioned: _,
      partitionInterval: __,
      ...plain
    } = first.snapshot.tables[0] ?? expect.unreachable('no table');
    const none = generateMigration({
      entities: [{ ...securedEvents, partition: undefined }],
      current: { ...first.snapshot, tables: [plain], partitionSetup: setup, schemaLocked: true },
      name: 'plain',
      rowSecurity: TENANTS,
    });
    expect(none.up).toBe('');
  });

  test('a `do` block of the author`s that calls the function is not taken for the lockdown', () => {
    const call = `perform "ultimate_maintain_partitions"('events', 'timestamptz', 'month', 2, null);`;
    for (const own of [
      `do $partitions$ begin ${call} insert into events select * from old_events; end $partitions$;`,
      `do $partitions$ begin ${call} insert into notes values ('<<"ultimate_partitions_lockdown">>'); end $partitions$;`,
    ]) {
      const setup = partitionSetupIn([{ up: first.up }, { up: own }]);
      expect(setup).toEqual(partitionSetupIn([{ up: first.up }]));
      // Nor is it something `x db gen` would write again: a squash has to keep it by hand.
      expect(ungeneratableStatements(own)).toHaveLength(1);
    }
    expect(ungeneratableStatements(first.up)).toEqual([]);
  });

  test(
    'the first migration with a partitioned table takes its function back, grants and all',
    async () => {
      const client = pgliteClient();
      try {
        await ensureRowSecurityRoles(client);
        await assumeRole(client, MIGRATOR_ROLE);
        const left = async (): Promise<unknown> =>
          client.query(
            raw(`select proname from pg_proc where proname = 'ultimate_maintain_partitions'`),
          );
        await applyScript(client, first.up);
        expect(await left()).toHaveLength(1);
        await applyScript(client, first.down);
        expect(await left()).toEqual([]);
        await applyScript(client, first.up);
      } finally {
        await client.close();
      }
    },
    PGLITE_BOOT_MS,
  );

  test('a changed `retain` or `ahead` writes the function again, and `down` the earlier one', () => {
    const setup = partitionSetupIn([{ up: first.up }]);
    const { partition } = securedEvents;
    if (partition === undefined) return expect.unreachable('the fixture is partitioned');
    const longer = { ...partition, retain: { after: '90d', afterMs: 90 * 86_400_000 } };
    for (const changed of [longer, { ...partition, ahead: 5 }]) {
      const next = again(setup, { ...securedEvents, partition: changed });
      expect(next.up).toContain('create or replace function "ultimate_maintain_partitions"');
      expect(next.up).not.toContain('select "ultimate_maintain_partitions"(');
      expect(next.destructive).toBe(false);
      expect(statementsOf(next.down).map((statement) => `${statement};`)).toEqual([
        ...(setup ?? []),
      ]);
    }
  });

  test('a partitioned table whose migrations hold no function at all gets one', () => {
    const step = again(undefined);
    expect(partitionSetupIn([step])).toEqual(partitionSetupIn([first]));
    expect(step.up).not.toContain('create table "');
    expect(step.down).toBe(`drop function if exists ${PARTITION_SIGNATURE};`);
    // And an app without such a table never sees it.
    const { partition: _, ...plain } = securedEvents;
    const none = { entities: [plain], name: 'plain' };
    const { snapshot } = generateMigration(none);
    expect(generateMigration({ ...none, current: snapshot }).up).toBe('');
  });

  test('rolling the policy of such a table back says what stays closed, and how to open it', () => {
    const setup = partitionSetupIn([first]);
    const guard = (tenants: typeof TENANTS.tenants, current: SchemaDescription) =>
      generateMigration({
        entities: [securedEvents],
        current,
        name: 'guard',
        rowSecurity: { enabled: true, tenants },
      });
    const open = { ...guard([], { tables: [] }).snapshot, partitionSetup: setup };
    const { up, down } = guard(TENANTS.tenants, open);
    expect(up).toContain('select "ultimate_maintain_partitions"(\'events\'');
    // Its text is the recorded one, and it is written all the same: so where that is, is asked too.
    expect(up.indexOf(PARTITION_HERE_SQL)).toBeGreaterThanOrEqual(0);
    expect(up.indexOf(PARTITION_HERE_SQL)).toBeLessThan(up.indexOf(setup?.[0] ?? ''));
    expect(down).toContain(
      '-- each partition of "events" stays closed to a statement that names it',
    );
    // One made in this very migration goes with its table.
    expect(first.down).not.toContain('stays closed');
  });

  test(
    'a grant given by hand outlives such a migration and its rollback',
    async () => {
      const client = pgliteClient();
      try {
        await ensureRowSecurityRoles(client);
        await assumeRole(client, MIGRATOR_ROLE);
        await applyScript(client, first.up);
        await run(client, 'reset role', 'create role worker');
        await assumeRole(client, MIGRATOR_ROLE);
        await run(client, `grant execute on function ${PARTITION_SIGNATURE} to worker`);
        const { partition = expect.unreachable('the fixture is partitioned') } = securedEvents;
        const next = again(partitionSetupIn([first]), {
          ...securedEvents,
          partition: { ...partition, ahead: 5 },
        });
        for (const script of [next.up, next.down]) {
          await applyScript(client, script);
          const may = await client.one(
            raw(
              `select has_function_privilege('worker', '${PARTITION_SIGNATURE}', 'execute') as may`,
            ),
          );
          expect(may).toEqual({ may: true });
        }
      } finally {
        await client.close();
      }
    },
    PGLITE_BOOT_MS,
  );

  test('a table name cannot end the body it is listed in', () => {
    const setup = partitionSetupSql([
      {
        table: `a'$partitions$; drop table x; --`,
        kind: 'date',
        unit: 'day',
        ahead: 1,
        keepMs: null,
      },
    ]);
    expect(setup.map((statement) => statementsOf(statement).length)).toEqual([1, 1]);
  });
});

describe('an app that still has the older function', () => {
  const testEarlier = (name: string, prove: (client: DbClient) => Promise<void>): void => {
    test(
      name,
      async () => {
        const client = pgliteClient();
        try {
          await ensureRowSecurityRoles(client);
          await assumeRole(client, MIGRATOR_ROLE);
          await applyScript(client, await earlier());
          await prove(client);
        } finally {
          await client.close();
        }
      },
      PGLITE_BOOT_MS,
    );
  };

  const later = async (client: DbClient): Promise<Date> => {
    const now = await serverNow(client);
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 15));
  };
  const refused = async (client: DbClient): Promise<DbError> => {
    await assumeRole(client, APP_ROLE);
    try {
      await maintainPartitions(client, securedEvents, await later(client));
    } catch (error) {
      if (error instanceof DbError) return error;
      throw error;
    }
    return expect.unreachable('the run was not refused');
  };

  testEarlier('the refused run says which command ends it', async (client) => {
    const error = await refused(client);
    expect(error.code).toBe('X_DB_STATEMENT_FAILED');
    expect(error.cause).toContain('role "x_app" owns nothing');
    expect(error.fix).toStartWith('x db gen "partitions" && x db migrate');
  });

  for (const args of ['seven', 'six']) {
    testEarlier(
      `till then the owner\`s run goes on with it, of ${args} arguments`,
      async (client) => {
        if (args === 'six') {
          const shipped = statementsOf(await earlier()).find((each) =>
            each.startsWith('create or replace function "ultimate_partitions"('),
          );
          const six = (shipped ?? expect.unreachable('it holds no partition function'))
            .replace(', since timestamptz default null)', ')')
            .replace(/date_trunc\(unit, since [^)]*\)/, 'head');
          await run(client, 'drop function "ultimate_partitions"', six);
        }
        expect(
          await client.query(
            raw(`select proname, pronargs from pg_proc where proname like 'ultimate%partitions'`),
          ),
        ).toEqual([{ proname: 'ultimate_partitions', pronargs: args === 'six' ? 6 : 7 }]);
        const now = await serverNow(client);
        const last = monthPartition('events', now, 2);
        await run(client, `drop table "${last}"`);
        expect(await maintainPartitions(client, securedEvents, now)).toEqual({
          created: [last],
          dropped: [],
        });
      },
    );
  }

  testEarlier(
    'the generated step writes one beside it, and neither half touches the earlier one',
    async (client) => {
      const functions = () =>
        client.query(
          raw(
            `select proname, prosrc, proacl::text, prosecdef from pg_proc where proname like 'ultimate%partitions' order by proname desc`,
          ),
        );
      await run(client, 'grant execute on function "ultimate_partitions" to x_app');
      const before = await functions();
      const { up, down } = again(undefined);
      expect(up).not.toContain('create table "');
      expect(ungeneratableStatements(up)).toEqual([]);
      await applyScript(client, up);
      expect(await functions()).toMatchObject([...before, { prosecdef: true }]);
      const last = monthPartition('events', await serverNow(client), 2);
      await run(client, `drop table "${last}"`);
      await assumeRole(client, APP_ROLE);
      const repaired = await maintainPartitions(client, securedEvents, await later(client));
      expect(repaired.created).toEqual([last]);

      await assumeRole(client, MIGRATOR_ROLE);
      await applyScript(client, down);
      expect(await functions()).toEqual(before);
      await applyScript(client, up);
      // The line for later is one to run, and one that a migration may hold. An older release's
      // function had six arguments, and may be there as well.
      const six = 'text, text, text, integer, bigint, timestamptz';
      await run(
        client,
        `create function "ultimate_partitions"(${six}) returns jsonb language sql as 'select null::jsonb'`,
      );
      const line = /last one is gone: (.*)$/m.exec(up)?.[1] ?? '';
      expect(ungeneratableStatements(line)).toEqual([]);
      await applyScript(client, line);
      expect(await functions()).toMatchObject([
        { proname: 'ultimate_maintain_partitions', prosecdef: true },
      ]);
    },
  );

  testEarlier(
    'a table the function merged last does not list is named, with the command',
    async (client) => {
      await applyScript(client, again(undefined).up);
      await run(client, 'create table audit (id uuid, at timestamptz) partition by range (at)');
      await assumeRole(client, APP_ROLE);
      const refusal = maintainPartitions(
        client,
        { ...securedEvents, table: 'audit' },
        await later(client),
      );
      await expect(refusal).rejects.toMatchObject({
        code: 'X_MIGRATION_PARTITION_CHANGE',
        cause: expect.stringContaining('no migration registered table "audit"'),
        fix: expect.stringMatching(/^x db gen "partitions" && x db migrate /),
        meta: { table: 'audit', sqlState: '42809' },
      });
    },
  );

  testEarlier(
    'a role without the grant is told the grant, which works as printed',
    async (client) => {
      await applyScript(client, again(undefined).up);
      const last = monthPartition('events', await serverNow(client), 2);
      await run(client, `drop table "${last}"`);
      await run(client, `revoke execute on function ${PARTITION_SIGNATURE} from "x_app"`);
      const error = await refused(client);
      expect(error.code).toBe('X_DB_STATEMENT_FAILED');
      expect(error.cause).toContain(`may not execute ${PARTITION_SIGNATURE}`);
      const grant = /^psql "\$DATABASE_URL" -c '([^']+)'/.exec(error.fix)?.[1] ?? '';
      expect(grant).toBe(`grant execute on function ${PARTITION_SIGNATURE} to "x_app"`);
      await assumeRole(client, MIGRATOR_ROLE);
      await run(client, grant);
      await assumeRole(client, APP_ROLE);
      expect(await maintainPartitions(client, securedEvents, await later(client))).toEqual({
        created: [last],
        dropped: [],
      });
    },
  );
});
