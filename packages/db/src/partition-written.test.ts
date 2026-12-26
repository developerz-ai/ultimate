// An app whose migration holds an older release's partition function: `x db gen` writes today's in a
// migration of its own, once, and touches no shipped one; until it has been applied the serving
// role's run names that command. The older text is the one the reference app's migration shipped.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner, and the shipped migration is found relative to this file.
import { join } from 'node:path';
import { declaredSchema } from './drift';
import type { EntityDescriptionLike } from './entity-shape';
import type { DbError } from './errors';
import { generateMigration } from './generate';
import { monthPartition } from './generate-partition-fixture';
import { maintainPartitions } from './generate-partition-run';
import type { SchemaDescription } from './introspect';
import type { Migration } from './migrate';
import { PARTITION_SIGNATURE, partitionSetupSql } from './partition-function';
import { PARTITION_RIGHTS } from './partition-rights';
import { applyScript, run, securedEvents, serverNow } from './partition-security-fixture';
import { partitionSetupIn, sameSetup } from './partition-written';
import { pgliteClient } from './pglite';
import { APP_ROLE, assumeRole, ensureRowSecurityRoles, MIGRATOR_ROLE } from './row-security-roles';
import { sidecarHash, snapshotChange, snapshotStates } from './snapshot-change';
import { raw } from './sql';
import { blockLabel } from './sql-tokens';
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
const olderFunction = async (): Promise<readonly string[]> =>
  partitionSetupIn([{ up: await Bun.file(SHIPPED).text() }]) ??
  expect.unreachable('the shipped migration holds no partition function');

describe('partitionSetupIn', () => {
  test('the function and its lockdown are read back as written, so nothing is written twice', () => {
    const setup = partitionSetupIn([{ up: first.up }]);
    expect(setup).toHaveLength(2);
    expect(again(setup).up).toBe('');
    // A checkout with the other line ending holds the same function.
    expect(again(partitionSetupIn([{ up: first.up.replaceAll('\n', '\r\n') }])).up).toBe('');
  });

  test('`x db gen` reads it through `declaredSchema`: an older one is replaced once', async () => {
    const [older = ''] = await olderFunction();
    const [fn = ''] = partitionSetupIn([{ up: first.up }]) ?? [];
    const shipped = { ...first, up: first.up.replace(fn, () => older) };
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
    const [older = ''] = await olderFunction();
    const [fn = ''] = partitionSetupIn([{ up: first.up }]) ?? [];
    const notes = { ...securedEvents, name: 'notes', table: 'notes', partition: undefined };
    // The chain as `x db gen` leaves it: a whole schema, then each migration's change alone.
    const chain: { readonly id: string; readonly up: string; readonly json: unknown }[] = [
      { id: '1_events', up: first.up.replace(fn, () => older), json: first.snapshot },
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
    expect(gen('4_labels', [ahead, notes, labels])).not.toContain('ultimate_partitions');
    expect(gen('5_again', [ahead, notes, labels])).toBe('');
    expect(chain).toHaveLength(4);
  });

  test('the last one written counts, in any spelling, and no function is none', () => {
    const types =
      'text, text, text, int, pg_catalog.int8, timestamp with time zone = now(), "since" timestamptz default null';
    const own = `CREATE FUNCTION public.ultimate_partitions(${types}) returns int as $$ $$`;
    expect(partitionSetupIn([{ up: first.up }, { up: `-- mine\n${own};` }])).toEqual([`${own};`]);
    expect(partitionSetupIn([{ up: own }, { up: first.up }])).toHaveLength(2);
    // Postgres folds an unquoted name to lower case and keeps a quoted one: another function.
    const upper = own.replace(
      'CREATE FUNCTION public.ultimate_partitions',
      'CREATE OR REPLACE\nFUNCTION ULTIMATE_PARTITIONS',
    );
    expect(partitionSetupIn([{ up: first.up }, { up: `${upper};` }])).toEqual([`${upper};`]);
    const quoted = upper.replace('ULTIMATE_PARTITIONS', '"ULTIMATE_PARTITIONS"');
    expect(partitionSetupIn([{ up: first.up }, { up: `${quoted};` }])).toHaveLength(2);
    expect(partitionSetupIn([{ up: 'select 1; -- ultimate_partitions' }])).toBeUndefined();
    expect(partitionSetupIn([])).toBeUndefined();
  });

  test('a function of the name with other arguments is another function, written or dropped', () => {
    const setup = partitionSetupIn([{ up: first.up }]);
    for (const other of [
      'create function public.ultimate_partitions(parent text) returns int as $$ $$;',
      'drop function ultimate_partitions(text);',
      'drop function if exists "ULTIMATE_PARTITIONS"(text, text, text, integer, bigint, timestamptz, timestamptz);',
      'drop function if exists ultimate_partitions(text, text, text, integer, bigint, timestamptz);',
      // One in a schema of somebody's own: `down` would put that one back, and never ours.
      `create function audit.${PARTITION_SIGNATURE} returns int as $$ $$;`,
      `drop function audit.${PARTITION_SIGNATURE}, "Public".${PARTITION_SIGNATURE};`,
      'drop function archive . ultimate_partitions;',
      // A type of somebody's own that is called like Postgres' own.
      'drop function ultimate_partitions(audit.text, text, text, integer, bigint, timestamptz, timestamptz);',
      'drop function ultimate_partitions(text, text, text, "a.b" . int4, bigint, timestamptz, timestamptz);',
    ]) {
      expect(partitionSetupIn([{ up: first.up }, { up: other }])).toEqual(setup);
    }
  });

  test.each([
    `drop function if exists ${PARTITION_SIGNATURE};`,
    'DROP\nFUNCTION public.ultimate_partitions CASCADE;',
    'drop routine other(int, text), ultimate_partitions(text, text, text, int4, int8, timestamp with time zone, timestamptz);',
    `drop function if exists ultimate_partitions(text, text, text, integer, bigint, timestamptz), "public".${PARTITION_SIGNATURE};`,
    'drop function "ultimate_partitions"(parent /* a, b) */ "text", text, text, pg_catalog . int4, bigint, timestamp with time zone, timestamptz);',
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
    const call = `perform "ultimate_partitions"('events', 'timestamptz', 'month', 2, null);`;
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
          client.query(raw(`select proname from pg_proc where proname = 'ultimate_partitions'`));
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
      expect(next.up).toContain('create or replace function "ultimate_partitions"');
      expect(next.up).not.toContain('select "ultimate_partitions"(');
      expect(next.destructive).toBe(false);
      // And after it, whose it was to call (`partition-rights.ts`).
      const [rights = '', ...earlier] = statementsOf(next.down).toReversed();
      expect(earlier.toReversed().map((statement) => `${statement};`)).toEqual([...(setup ?? [])]);
      expect(blockLabel(rights)).toBe(PARTITION_RIGHTS);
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
    expect(up).toContain('select "ultimate_partitions"(\'events\'');
    expect(down).toContain(
      '-- each partition of "events" stays closed to a statement that names it',
    );
    // One made in this very migration goes with its table.
    expect(first.down).not.toContain('stays closed');
  });

  test('a function that a migration wrote without `or replace` comes back too', () => {
    const plain = partitionSetupIn([
      { up: first.up.replace('create or replace function', 'CREATE\nFUNCTION') },
    ]);
    expect(plain?.[0]).toStartWith('CREATE\nFUNCTION');
    const { partition = expect.unreachable('the fixture is partitioned') } = securedEvents;
    const next = again(plain, { ...securedEvents, partition: { ...partition, ahead: 5 } });
    expect(next.down).toStartWith('create or replace function "ultimate_partitions"(');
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

  test(
    'an older argument list comes back alone, so a call of five arguments names one function',
    async () => {
      const older =
        'create or replace function "ultimate_partitions"(parent text, kind text, unit text, ahead integer, keep_ms bigint, instant timestamptz default now()) returns jsonb language sql as $$ select to_jsonb(6) $$;';
      const step = again(partitionSetupIn([{ up: older }]));
      const client = pgliteClient();
      try {
        await applyScript(client, older);
        await applyScript(client, step.up);
        await applyScript(client, step.down);
        const answer = await client.one(
          raw(`select "ultimate_partitions"('events', 'timestamptz', 'month', 2, null) as result`),
        );
        expect(answer).toEqual({ result: 6 });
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
  const client = pgliteClient();

  beforeAll(async () => {
    await ensureRowSecurityRoles(client);
    await assumeRole(client, MIGRATOR_ROLE);
    const older = await olderFunction();
    expect(older).toHaveLength(1);
    // The older release's migration for the same entity: its function, and nothing after it.
    const today = partitionSetupIn([{ up: first.up }]) ?? [];
    const [fn = '', lockdown = ''] = today;
    await applyScript(client, first.up.replace(fn, () => older[0] ?? '').replace(lockdown, ''));
  }, PGLITE_BOOT_MS);
  afterAll(() => client.close());

  const later = async (): Promise<Date> => {
    const now = await serverNow(client);
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 15));
  };
  const refused = async (): Promise<DbError> => {
    await assumeRole(client, APP_ROLE);
    try {
      await maintainPartitions(client, securedEvents, await later());
    } catch (error) {
      return error as DbError;
    }
    return expect.unreachable('the run was not refused');
  };

  test('the refused run says which command ends it', async () => {
    const error = await refused();
    expect(error.code).toBe('X_DB_STATEMENT_FAILED');
    expect(error.cause).toContain('role "x_app" owns nothing');
    expect(error.fix).toStartWith('x db gen "partitions" && x db migrate');
  });

  test('the generated step repairs it, and its `down` puts the older one back', async () => {
    const step = again(await olderFunction());
    expect(step.up).not.toContain('create table "');
    await assumeRole(client, MIGRATOR_ROLE);
    await applyScript(client, step.up);
    const last = monthPartition('events', await serverNow(client), 2);
    await run(client, `drop table "${last}"`);
    await assumeRole(client, APP_ROLE);
    const repaired = await maintainPartitions(client, securedEvents, await later());
    expect(repaired.created).toEqual([last]);

    await assumeRole(client, MIGRATOR_ROLE);
    const may = async (): Promise<unknown> =>
      client.one(
        raw(
          `select has_function_privilege('stranger', '${PARTITION_SIGNATURE}', 'execute') as may`,
        ),
      );
    await run(client, 'reset role', 'create role stranger');
    await assumeRole(client, MIGRATOR_ROLE);
    expect(await may()).toEqual({ may: false });
    await applyScript(client, step.down);
    // That one runs as whoever calls it, and every role could.
    expect(await may()).toEqual({ may: true });
    expect(sameSetup(partitionSetupIn([{ up: step.down }]) ?? [], await olderFunction())).toBe(
      true,
    );
    await applyScript(client, step.up);
  });

  test('a table the function merged last does not list is named, with the command', async () => {
    await assumeRole(client, MIGRATOR_ROLE);
    await run(client, 'create table audit (id uuid, at timestamptz) partition by range (at)');
    await assumeRole(client, APP_ROLE);
    const refusal = maintainPartitions(client, { ...securedEvents, table: 'audit' }, await later());
    await expect(refusal).rejects.toMatchObject({
      code: 'X_MIGRATION_PARTITION_CHANGE',
      cause: expect.stringContaining('no migration registered table "audit"'),
      fix: expect.stringMatching(/^x db gen "partitions" && x db migrate /),
    });
  });

  test('a role without the grant is told the grant, which works as printed', async () => {
    await assumeRole(client, MIGRATOR_ROLE);
    await run(client, `revoke execute on function ${PARTITION_SIGNATURE} from "x_app"`);
    const error = await refused();
    expect(error.cause).toContain('may not execute');
    const grant = /^psql "\$DATABASE_URL" -c '([^']+)'/.exec(error.fix)?.[1] ?? '';
    expect(grant).toStartWith('grant execute on function');
    await assumeRole(client, MIGRATOR_ROLE);
    await run(client, grant);
    await assumeRole(client, APP_ROLE);
    expect((await maintainPartitions(client, securedEvents, await later())).dropped).toEqual([]);
  });
});
