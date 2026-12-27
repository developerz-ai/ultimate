// TEST-ONLY. What the serving role can and cannot get out of `ultimate_maintain_partitions`, as data: one
// list for the embedded PGlite (`partition-security.test.ts`) and for Postgres with roles an
// operator named (`partition-security.live.test.ts`). `events` and `metrics` are partitioned by the
// framework, `audit` by hand, `notes` not at all; the migrator owns them, the app role has their DML.

import { expect } from 'bun:test';
import type { DbClient } from './client';
import type { EntityDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { generateMigration } from './generate';
import { monthPartition, partitionedEvents, partitionsOf } from './generate-partition-fixture';
import { maintainPartitions } from './generate-partition-run';
import { setLocal } from './local-settings';
import { PARTITION_SIGNATURE } from './partition-function';
import { partitionSetupIn } from './partition-written';
import { TENANT_SETTING } from './row-security';
import { MINE, OTHER } from './row-security-escape-fixture';
import { raw } from './sql';
import { sqlState } from './sqlstate';
import { statementsOf } from './statement-split';
import { withTransaction } from './transaction';

/** The two roles of one database and its superuser, each as a client that acts as it. */
export interface PartitionSeat {
  readonly server: () => Promise<DbClient>;
  readonly migrator: () => Promise<DbClient>;
  readonly app: () => Promise<DbClient>;
}

const DAY_MS = 86_400_000;
const KEEP_DAYS = 40;
const plain = partitionedEvents('events', {
  column: 'at',
  interval: 'month',
  ahead: 2,
  retain: { after: `${KEEP_DAYS}d`, afterMs: KEEP_DAYS * DAY_MS },
});
const [id] = plain.columns;
/** A tenant table, so its policy is what a partition must not be a way around. */
export const securedEvents: EntityDescriptionLike = {
  ...plain,
  columns: [
    ...plain.columns,
    ...(id === undefined
      ? []
      : [{ ...id, property: 'orgId', column: 'org_id', primaryKey: false }]),
  ],
};

/** A second table on the function's list, of no tenant. */
export const securedMetrics: EntityDescriptionLike = {
  ...plain,
  name: 'metrics',
  table: 'metrics',
  indexes: [],
};

export const securedMigration = (): string =>
  generateMigration({
    entities: [securedEvents, securedMetrics],
    name: 'events',
    rowSecurity: { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] },
  }).up;

export const run = async (client: DbClient, ...statements: readonly string[]): Promise<void> => {
  for (const statement of statements) await client.execute(raw(statement));
};

export const applyScript = (client: DbClient, script: string): Promise<void> =>
  run(client, ...statementsOf(script));

/** The schema every proof starts from, made by the migrator. */
export async function prepareSeat(seat: PartitionSeat): Promise<void> {
  const migrator = await seat.migrator();
  await applyScript(migrator, securedMigration());
  await run(
    migrator,
    'create table audit (id uuid not null, at timestamptz not null) partition by range (at)',
    'create table notes (id uuid primary key)',
  );
}

export const serverNow = async (client: DbClient): Promise<Date> =>
  new Date(
    (await client.one<{ now: string }>(raw(`select to_json(now())#>>'{}' as now`)))?.now ?? '',
  );

/** The SQLSTATE and the text a statement was refused with. */
const refusal = async (send: Promise<unknown>): Promise<readonly [string | undefined, string]> => {
  try {
    await send;
  } catch (error) {
    return [sqlState(error), error instanceof DbError ? error.cause : String(error)];
  }
  return expect.unreachable('the statement was not refused');
};

interface Answer {
  readonly created: readonly string[];
  readonly expired: readonly unknown[];
  readonly dropped: readonly string[];
}

/** The function, called with a caller's own arguments rather than the framework's. */
const call = async (client: DbClient, args: string): Promise<Answer> => {
  const row = await client.one<{ result: Answer }>(
    raw(`select "ultimate_maintain_partitions"(${args}) as result`),
  );
  return row?.result ?? expect.unreachable('the function answered nothing');
};

/** `count(*)` of `table` as tenant `MINE`. */
const seen = (client: DbClient, table: string): Promise<number> =>
  withTransaction(
    async (tx) => {
      await setLocal(tx, { [TENANT_SETTING]: MINE });
      return (
        (await tx.one<{ n: number }>(raw(`select count(*)::int as n from "${table}"`)))?.n ?? -1
      );
    },
    { client },
  );

const roleOf = async (client: DbClient): Promise<string> =>
  (await client.one<{ role: string }>(raw('select current_user::text as role')))?.role ?? '';

type Proof = (seat: PartitionSeat) => Promise<void>;

/** Each leaves the schema as `prepareSeat` made it. */
export const PARTITION_PROOFS: Readonly<Record<string, Proof>> = {
  'it creates the next partition, which the migrator owns and nobody reads by name': async (
    seat,
  ) => {
    let client = await seat.migrator();
    const now = await serverNow(client);
    const last = monthPartition('events', now, 2);
    await run(client, `drop table "${last}"`);
    client = await seat.app();
    expect((await maintainPartitions(client, securedEvents, now)).created).toEqual([last]);

    client = await seat.migrator();
    const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 9)).toISOString();
    for (const tenant of [MINE, OTHER]) {
      await run(
        client,
        `insert into events (id, at, kind, org_id) values (gen_random_uuid(), '${at}', 'k', '${tenant}')`,
      );
    }
    const made = await client.one(
      raw(
        `select pg_get_userbyid(c.relowner) = current_user as mine, c.relrowsecurity as guarded, c.relforcerowsecurity as forced from pg_class c where c.relname = '${last}'`,
      ),
    );
    expect(made).toEqual({ mine: true, guarded: true, forced: true });

    client = await seat.app();
    expect(await seen(client, 'events')).toBe(1);
    expect(await seen(client, last)).toBe(0);
    const byName = `insert into "${last}" (id, at, kind, org_id) values (gen_random_uuid(), '${at}', 'k', '${MINE}')`;
    expect((await refusal(run(client, byName)))[0]).toBe('42501');
    await run(await seat.migrator(), 'delete from events');
  },

  'it retires what `retain` expired, oldest first, and nothing younger': async (seat) => {
    let client = await seat.migrator();
    const now = await serverNow(client);
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 4, 9));
    const older = [-4, -3, -2, -1].map((months) => monthPartition('events', now, months));
    expect(await maintainPartitions(client, securedEvents, now, { from })).toEqual({
      created: older,
      dropped: [],
    });
    client = await seat.app();
    // An app whose clock stands still keeps what it would have kept: nothing goes early for it.
    expect((await maintainPartitions(client, securedEvents, from)).dropped).toEqual([]);
    const cut = now.getTime() - KEEP_DAYS * DAY_MS;
    const expired = older.filter(
      (_, at) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + at - 3, 1) <= cut,
    );
    expect(expired.length).toBeGreaterThanOrEqual(2);
    const swept = await maintainPartitions(client, securedEvents, now);
    expect(swept).toEqual({ created: [], dropped: expired });
    const kept = older.filter((name) => !expired.includes(name));
    expect(await partitionsOf(client, 'events')).toEqual([
      ...kept,
      ...[0, 1, 2].map((months) => monthPartition('events', now, months)),
    ]);
    await run(await seat.migrator(), ...kept.map((name) => `drop table "${name}"`));
  },

  'a clock, a retention, a unit and a count of its own drop nothing and make nothing odd': async (
    seat,
  ) => {
    const client = await seat.app();
    const now = await serverNow(client);
    const before = await partitionsOf(client, 'events');
    // A retention of zero, on a table whose whole past would be gone by now + 0.
    expect(await call(client, `'events', 'date', 'year', 500, 0, now()`)).toEqual({
      created: [],
      expired: [],
      dropped: [],
    });
    expect(await partitionsOf(client, 'events')).toEqual(before);
    // A clock a millennium ahead expires no row of today.
    const far = await call(client, `'events', 'timestamptz', 'month', 2, 0, '2999-06-15'`);
    expect(far).toEqual({ created: [], expired: [], dropped: [] });
    expect(await partitionsOf(client, 'events')).toEqual(before);
    expect(before).toContain(monthPartition('events', now, 0));
  },

  'whatever window it names, and however often, there are never more than today`s partitions':
    async (seat) => {
      let client = await seat.migrator();
      const now = await serverNow(client);
      const due = [0, 1, 2].map((months) => monthPartition('events', now, months));
      expect(await partitionsOf(client, 'events')).toEqual(due);
      const [, next = '', last = ''] = due;
      await run(client, `drop table "${next}", "${last}"`);
      client = await seat.app();
      const ask = (window: string) => call(client, `'events', 'x', 'x', 2, null, ${window}`);
      // Seven centuries off, it makes what is due today, and the same call again makes nothing.
      expect((await ask(`'2700-01-01'`)).created).toEqual([next, last]);
      expect((await ask(`'2700-01-01'`)).created).toEqual([]);
      for (const instant of [
        `'2026-12-01'`,
        `'1900-01-01'`,
        `'0044-03-15 BC'`,
        `'294276-01-01'`,
        `'infinity'`,
        `'-infinity'`,
        'null',
        'null, null',
        `now() + interval '3 months'`,
        `now() - interval '10 years'`,
      ]) {
        expect([instant, (await ask(instant)).created]).toEqual([instant, []]);
        expect([instant, await partitionsOf(client, 'events')]).toEqual([instant, due]);
      }
      for (const range of [
        `'2700-01-01', '2500-01-01'`,
        `'2026-12-01', '2000-01-01'`,
        `now(), 'infinity'`,
        `now(), '-infinity'`,
        'now(), now()',
        `null, '1900-01-01'`,
      ]) {
        const [state, text] = await refusal(ask(range));
        expect([range, state]).toEqual([range, '42501']);
        expect(text).toContain('for the owner of table events');
        expect([range, await partitionsOf(client, 'events')]).toEqual([range, due]);
      }
      // Four hundred windows in one statement, then as many transactions as a loop would send.
      const made = await client.one<{ n: number }>(
        raw(
          `select count(*) filter (where r -> 'created' <> '[]')::int as n from generate_series(-200, 200) g, lateral (select "ultimate_maintain_partitions"('events', 'x', 'x', 2, null, now() + g * interval '1 month') as r) c`,
        ),
      );
      expect(made).toEqual({ n: 0 });
      for (let month = -40; month <= 40; month += 1) {
        await ask(`now() + ${month} * interval '1 month'`);
      }
      expect(await partitionsOf(client, 'events')).toEqual(due);
    },

  'a range back in time is made by the owner, with the call the refused role is told': async (
    seat,
  ) => {
    let client = await seat.app();
    const now = await serverNow(client);
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 9));
    const before = await partitionsOf(client, 'events');
    let refused: unknown;
    try {
      await maintainPartitions(client, securedEvents, now, { from });
    } catch (error) {
      refused = error;
    }
    if (!(refused instanceof DbError)) return expect.unreachable('the range was not refused');
    expect(refused.cause).toContain('that range is its owner');
    expect(await partitionsOf(client, 'events')).toEqual(before);
    // The line as a shell reads it: the double-quoted word after `-c`.
    const line = /^psql "\$DATABASE_URL" -c "((?:[^"\\]|\\")+)" {3}#/.exec(refused.fix)?.[1] ?? '';
    client = await seat.migrator();
    // An untyped literal is `text` to Postgres when any overload takes one, and a role that may
    // create in the schema can add that overload: the printed line must still reach ours.
    const overload = `"ultimate_maintain_partitions"(text, text, text, integer, text, timestamptz, text)`;
    await run(
      client,
      `create function ${overload} returns int language plpgsql as $$ begin raise 'planted'; end $$`,
    );
    try {
      await run(client, line.replaceAll('\\"', '"'));
    } finally {
      await run(client, `drop function ${overload}`);
    }
    const made = monthPartition('events', now, -1);
    expect(await partitionsOf(client, 'events')).toEqual([made, ...before]);
    await run(client, `drop table "${made}"`);
  },

  'a table no migration registered is refused, however it is partitioned or spelled': async (
    seat,
  ) => {
    const client = await seat.app();
    const args = `'timestamptz', 'month', 2, 0`;
    const [state, text] = await refusal(call(client, `'audit', ${args}`));
    expect(state).toBe('42809');
    expect(text).toContain('X_MIGRATION_PARTITION_CHANGE: no migration registered');
    expect(await partitionsOf(client, 'audit')).toEqual([]);
    const spellings = ['notes', 'pg_class', 'public.events', '"events"', 'events_p', 'nowhere'];
    for (const name of [...spellings, `events"; drop table notes; --`]) {
      expect((await refusal(call(client, `'${name}', ${args}`)))[0]).toBe('42809');
    }
    expect((await refusal(call(client, `null, ${args}`)))[0]).toBe('42809');
    expect(await client.one(raw(`select to_regclass('notes')::text as t`))).toEqual({ t: 'notes' });
  },

  'a bound that would loop for ever is refused to the owner too': async (seat) => {
    const client = await seat.migrator();
    const before = await partitionsOf(client, 'events');
    const head = `'events', 'timestamptz', 'month', 2, null`;
    for (const bounds of [
      `'infinity'`,
      `'-infinity'`,
      `now(), '-infinity'`,
      `now(), '0044-03-15 BC'`,
      `'9998-12-15'`,
      `'294276-01-01'`,
      `now(), '0900-01-01'`,
    ]) {
      const [state, text] = await refusal(call(client, `${head}, ${bounds}`));
      expect([bounds, state]).toEqual([bounds, '22023']);
      expect(text).toContain('is no range');
    }
    expect(await partitionsOf(client, 'events')).toEqual(before);
  },

  'the same role still creates and drops no table of its own, nor the function': async (seat) => {
    const client = await seat.app();
    const [first = ''] = await partitionsOf(client, 'events');
    for (const statement of [
      'create table mine (id int)',
      `create table mine partition of events for values from ('2001-01-01') to ('2001-02-01')`,
      `create table mine partition of audit for values from ('2001-01-01') to ('2001-02-01')`,
      'drop table notes',
      'drop table events',
      `drop table "${first}"`,
      `alter table events detach partition "${first}"`,
      `alter table "${first}" disable row level security`,
      `alter function ${PARTITION_SIGNATURE} security invoker`,
      `alter function ${PARTITION_SIGNATURE} reset search_path`,
      `drop function ${PARTITION_SIGNATURE}`,
      `create or replace function ${PARTITION_SIGNATURE.replace(/\(.*/, '')}(parent text, kind text, unit text, ahead integer, keep_ms bigint, instant timestamptz default now(), since timestamptz default null) returns jsonb language sql as 'select null::jsonb'`,
    ]) {
      expect([statement, (await refusal(run(client, statement)))[0]]).toEqual([statement, '42501']);
    }
  },

  'names it shadows, in a temporary schema or on a path of its own, change nothing': async (
    seat,
  ) => {
    let client = await seat.migrator();
    const now = await serverNow(client);
    const last = monthPartition('events', now, 2);
    await run(client, `drop table "${last}"`);
    // As on a server upgraded from Postgres 14, where every role may create in `public`.
    const role = await roleOf(await seat.app());
    await run(await seat.server(), `grant create on schema public to "${role}"`);

    client = await seat.app();
    const hijack = (name: string, args: string, returns: string): string =>
      `create function public."${name}"(${args}) returns ${returns} language plpgsql as $f$ begin raise exception 'hijacked as %', current_user; end $f$`;
    // Each a closer match than `pg_catalog`'s own for a call the function makes.
    const traps = [
      ['length', 'name', 'integer'],
      ['left', 'name, integer', 'text'],
      ['right', 'name, integer', 'text'],
    ] as const;
    await run(client, ...traps.map(([name, args, returns]) => hijack(name, args, returns)));
    await run(
      client,
      'create temporary table events (id uuid, at timestamptz) partition by range (at)',
      'create temporary table pg_class (oid oid, relname name)',
      'create temporary table pg_inherits (inhrelid oid, inhparent oid)',
      'set search_path = pg_temp, public, pg_catalog',
    );
    // The app's own statement names nothing on that path: the function's names are what is judged.
    const answer = await client.one<{ result: Answer }>(
      raw(
        `select public."ultimate_maintain_partitions"('events', 'timestamptz', 'month', 2, 0) as result`,
      ),
    );
    await run(
      client,
      'reset search_path',
      'drop table pg_temp.events, pg_temp.pg_class, pg_temp.pg_inherits',
      ...traps.map(([name, args]) => `drop function public."${name}"(${args})`),
    );
    await run(await seat.server(), `revoke create on schema public from "${role}"`);
    expect(answer?.result.created).toEqual([last]);
    expect(await partitionsOf(await seat.app(), 'events')).toContain(last);
  },

  'the right to insert into one table is no right over another, and ends with the grant': async (
    seat,
  ) => {
    const role = await roleOf(await seat.app());
    const migrator = await seat.migrator();
    const now = await serverNow(migrator);
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 4, 9));
    await maintainPartitions(migrator, securedMetrics, now, { from });
    const before = await partitionsOf(migrator, 'metrics');
    await run(migrator, `revoke insert on metrics from "${role}"`);

    let client = await seat.app();
    for (const keep of ['0', 'null']) {
      const [state, text] = await refusal(call(client, `'metrics', 'x', 'x', 0, ${keep}`));
      expect(state).toBe('42501');
      expect(text).toContain('insert on table metrics');
    }
    expect(await partitionsOf(client, 'metrics')).toEqual(before);
    expect((await maintainPartitions(client, securedEvents, now)).created).toEqual([]);

    // The grant gone and the lockdown applied again: the `execute` it once gave opens nothing.
    client = await seat.migrator();
    await run(client, `revoke insert on events from "${role}"`);
    for (const statement of partitionSetupIn([{ up: securedMigration() }]) ?? []) {
      await run(client, statement);
    }
    expect((await refusal(call(await seat.app(), `'events', 'x', 'x', 0, 0`)))[0]).toBe('42501');

    // A role that may fill some of its columns inserts all the same, and needs the partition.
    client = await seat.migrator();
    await run(client, `grant insert (id, at) on metrics to "${role}"`);
    const swept = await maintainPartitions(await seat.app(), securedMetrics, now);
    expect(swept.dropped.length).toBeGreaterThanOrEqual(2);
    client = await seat.migrator();
    await run(
      client,
      `revoke insert (id, at) on metrics from "${role}"`,
      `grant insert on events, metrics to "${role}"`,
    );
  },

  'only a role that writes to the table may run it': async (seat) => {
    const client = await seat.migrator();
    const may = async (role: string): Promise<unknown> =>
      (
        await client.one<{ may: boolean }>(
          raw(
            `select has_function_privilege('${role}', '${PARTITION_SIGNATURE}', 'execute') as may`,
          ),
        )
      )?.may;
    // A role Postgres ships, so it holds exactly what `public` does.
    expect(await may('pg_monitor')).toBe(false);
    // A new role that may fill some columns alone: the function serves it, so it may call it.
    const writer = `${await roleOf(await seat.app())}_col`;
    await run(await seat.server(), `create role ${writer}`);
    try {
      const migrator = await seat.migrator();
      await run(migrator, `grant insert (id, at) on events to ${writer}`);
      expect(await may(writer)).toBe(false);
      await run(migrator, ...(partitionSetupIn([{ up: securedMigration() }]) ?? []));
      expect(await may(writer)).toBe(true);
      expect(await may('pg_monitor')).toBe(false);
    } finally {
      await run(await seat.server(), `drop owned by ${writer}`, `drop role ${writer}`);
    }
    await seat.migrator();
    const app = await roleOf(await seat.app());
    await seat.migrator();
    expect(await may(app)).toBe(true);
    const set = await client.one<{ definer: boolean; settings: unknown }>(
      raw(
        `select prosecdef as definer, to_jsonb(proconfig) as settings from pg_proc where oid = '${PARTITION_SIGNATURE}'::regprocedure`,
      ),
    );
    expect(set).toEqual({
      definer: true,
      settings: [
        'DateStyle=ISO, YMD',
        'TimeZone=UTC',
        'row_security=off',
        'constraint_exclusion=on',
        'search_path=pg_catalog, public, pg_temp',
      ],
    });
  },
};
