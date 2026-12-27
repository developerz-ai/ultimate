// What a partition holds is what its bound says, and its name is only a name: the retention that
// drops it, the check that a period has its partition, and the sweep that closes it. On Postgres,
// some of it with a second session in between. Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { DbClient, PostgresClient, ReservableClient } from './client';
import { DbError } from './errors';
import { monthPartition, partitionsOf } from './generate-partition-fixture';
import { maintainPartitions } from './generate-partition-run';
import { PARTITION_SIGNATURE, partitionSetupSql, retiringComment } from './partition-function';
import {
  openPartitionDatabase,
  type PartitionDatabase,
  startedWhileHeld,
} from './partition-live-fixture';
import { run, securedEvents, serverNow } from './partition-security-fixture';
import { raw } from './sql';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;

describe.skipIf(!hasPostgres)('live · postgres · a partition is what its bound says', () => {
  let database: PartitionDatabase;
  let migrator: DbClient;
  let app: DbClient;
  let now = new Date(0);
  const month = (offset: number): string => monthPartition('events', now, offset);
  const start = (offset: number): string =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString();
  /** The partition named after month `name`, for the months `from` up to `to`. */
  const partition = (name: number, from: number, to: number): string =>
    `create table ${month(name)} partition of events for values from ('${start(from)}') to ('${start(to)}')`;
  const maintain = (client: DbClient) => maintainPartitions(client, securedEvents, now);

  beforeAll(async () => {
    database = await openPartitionDatabase(url ?? '');
    ({ migrator, app } = database);
    now = await serverNow(app);
  });
  afterAll(() => database?.close());
  beforeEach(async () => {
    const left = await partitionsOf(migrator, 'events');
    await run(migrator, ...left.map((name) => `drop table ${name}`));
    await maintain(migrator);
  });

  /** Marked, detached, and dead before the drop: the fourth transaction of the owner's run. */
  const dying = (): ReservableClient => {
    let transactions = 0;
    return {
      query: (fragment) => migrator.query(fragment),
      one: (fragment) => migrator.one(fragment),
      execute: (fragment) => migrator.execute(fragment),
      reserve: () => {
        transactions += 1;
        if (transactions === 4) return Promise.reject(new Error('the process died'));
        return (migrator as PostgresClient).reserve();
      },
    };
  };

  /** The two who retire one: the function, asked by the role that serves, and the owner's run. */
  const runs: readonly (readonly [string, () => DbClient])[] = [
    ['the function', () => app],
    ['the owner`s run', () => migrator],
  ];

  test.each(runs)(
    '%s keeps one whose name has expired and whose months have not',
    async (_, by) => {
      await run(migrator, partition(-9, -9, 0));
      expect(await maintain(by())).toEqual({ created: [], dropped: [] });
      expect(await partitionsOf(migrator, 'events')).toContain(month(-9));
      await run(migrator, `drop table ${month(-9)}`, partition(-8, -9, -7));
      expect((await maintain(by())).dropped).toEqual([month(-8)]);
      // Without an end there is no day on which it has expired.
      await run(
        migrator,
        `drop table ${month(0)}, ${month(1)}, ${month(2)}`,
        `create table ${month(-9)} partition of events for values from ('${start(-9)}') to (maxvalue)`,
        `alter table ${month(-9)} rename to events_all`,
      );
      await run(migrator, `alter table events_all rename to ${month(-9)}`);
      // It holds this month and the ones ahead as well, whatever its name says.
      expect(await maintain(by())).toEqual({ created: [], dropped: [] });
      expect(await partitionsOf(migrator, 'events')).toEqual([month(-9)]);
    },
  );

  // Held so that the run has listed the partition, and waits for the lock it judges it again under.
  const held: readonly (readonly [string, () => DbClient, () => string])[] = [
    ['the function', () => app, () => 'lock table only events in access share mode'],
    ['the owner`s run', () => migrator, () => `lock table ${month(-9)} in share mode`],
  ];
  test.each(held)('%s keeps one that is another by its second look', async (_, by, hold) => {
    const later = `for values from ('${start(5)}') to ('${start(6)}')`;
    // Another table under the name, and the same table hung in again over months to come.
    for (const change of [
      [`drop table ${month(-9)}`, partition(-9, 5, 6)],
      [
        `alter table events detach partition ${month(-9)}`,
        `alter table events attach partition ${month(-9)} ${later}`,
      ],
    ]) {
      await run(
        migrator,
        partition(-9, -9, -8),
        `alter table ${month(-9)} enable row level security, force row level security`,
      );
      const outcome = await startedWhileHeld(database, [hold()], () => maintain(by()), change);
      expect(outcome).toEqual({ created: [], dropped: [] });
      expect(await partitionsOf(migrator, 'events')).toContain(month(-9));
      await run(migrator, `drop table ${month(-9)}`);
    }
  });

  test.each(held)(
    '%s keeps one that is another table`s by its second look',
    async (_, by, hold) => {
      const name = month(-9);
      await run(
        migrator,
        'create table elsewhere (like events) partition by range (at)',
        partition(-9, -9, -8),
        `alter table ${name} enable row level security, force row level security`,
        `insert into ${name} (id, at, kind, org_id) values (gen_random_uuid(), '${start(-9)}', 'k', gen_random_uuid())`,
      );
      const outcome = await startedWhileHeld(database, [hold()], () => maintain(by()), [
        `alter table events detach partition ${name}`,
        `alter table elsewhere attach partition ${name} for values from ('${start(-9)}') to ('${start(-8)}')`,
      ]);
      expect(outcome).toEqual({ created: [], dropped: [] });
      expect(await partitionsOf(migrator, 'elsewhere')).toEqual([name]);
      await run(migrator, 'drop table elsewhere');
    },
  );

  test.each(runs)(
    '%s says so when the partition of this month holds another one',
    async (_, by) => {
      // Another month altogether, one that ends before this one is over, and one with no month at all.
      const rest = `create table ${month(0)} partition of events default`;
      for (const held of [partition(0, 7, 8), partition(0, -1, 0), rest]) {
        await run(migrator, `drop table ${month(0)}`, held);
        await expect(maintain(by())).rejects.toMatchObject({ meta: { sqlState: '42P07' } });
      }
    },
  );

  test.each(runs)(
    '%s takes one that was hung in for the month while it waited, under another name',
    async (_, by) => {
      await run(migrator, `drop table ${month(1)}, ${month(2)}`);
      const other = `create table events_other partition of events for values from ('${start(1)}') to ('${start(2)}')`;
      expect(await startedWhileHeld(database, [other], () => maintain(by()))).toEqual({
        created: [month(2)],
        dropped: [],
      });
      await run(migrator, 'drop table events_other');
    },
  );

  test.each(runs)(
    '%s says how to hang in a partition of this month whose detach was interrupted',
    async (_, by) => {
      const row = () =>
        run(
          migrator,
          `insert into events (id, at, kind, org_id) values (gen_random_uuid(), now(), 'x', gen_random_uuid())`,
        );
      await row();
      // The second half of the detach waits for this reader, and gives up: the first half stays.
      const reader = database.as(database.owner);
      const detaching = database.as(database.owner);
      await run(reader, 'begin', 'select from events limit 0');
      await run(detaching, `set lock_timeout to '100ms'`);
      const detach = `alter table events detach partition ${month(0)} concurrently`;
      await expect(run(detaching, detach)).rejects.toMatchObject({ meta: { sqlState: '55P03' } });
      await run(reader, 'commit');
      await expect(row()).rejects.toMatchObject({ meta: { sqlState: '23514' } });

      const refusal = await maintain(by()).catch((error: unknown) => error);
      expect(refusal).toMatchObject({ meta: { sqlState: '55000' } });
      const cause = refusal instanceof Error ? String(refusal.cause) : '';
      const line =
        /: (alter table [^;]+ finalize; alter table .*? TO \('[^']+'\))/.exec(cause)?.[1] ?? '';
      await run(migrator, ...line.split('; '));
      expect(await maintain(by())).toEqual({ created: [], dropped: [] });
      await row();
      const [held] = await migrator.query(raw(`select count(*)::int as rows from ${month(0)}`));
      expect(held).toEqual({ rows: 2 });
    },
  );

  test.each(runs)(
    '%s keeps one whose run died after the detach until its own months have expired',
    async (_, by) => {
      const { partition: declared } = securedEvents;
      if (declared === undefined) return expect.unreachable('the fixture is partitioned');
      const keeping = (days: number) => {
        const afterMs = days * 86_400_000;
        const retain = { after: `${String(days)}d`, afterMs };
        return { entity: { ...securedEvents, partition: { ...declared, retain } }, afterMs };
      };
      /** One run under a retention of `days`, with the function that a migration writes for it. */
      const runKeeping = async (days: number): Promise<readonly string[]> => {
        const { entity, afterMs } = keeping(days);
        const listed = { table: 'events', kind: 'timestamptz', unit: 'month', ahead: 2 };
        await run(migrator, ...partitionSetupSql([{ ...listed, keepMs: afterMs }]));
        return (await maintainPartitions(by(), entity, now)).dropped;
      };
      const table = month(-9);
      const there = async (): Promise<unknown> =>
        (
          await migrator.one<{ there: boolean }>(
            raw(`select to_regclass('${table}') is not null as there`),
          )
        )?.there;
      await run(migrator, partition(-9, -9, -3));
      await expect(maintain(dying())).rejects.toThrow();
      expect(await partitionsOf(migrator, 'events')).not.toContain(table);

      // The month of its name is past 200 days, the last one it holds is not.
      expect(await runKeeping(200)).toEqual([]);
      expect(await there()).toBe(true);
      // The mark of an older release says no end, so the clock alone says nothing.
      const [mark] = await migrator.query<{ text: string }>(
        raw(`select obj_description('${table}'::regclass, 'pg_class') as text`),
      );
      await run(migrator, `comment on table ${table} is 'ultimate:partition-retiring'`);
      expect(await runKeeping(60)).toEqual([]);
      expect(await there()).toBe(true);
      await run(migrator, `comment on table ${table} is '${mark?.text ?? ''}'`);
      expect(await runKeeping(60)).toEqual([table]);
    },
  );

  test.each(runs)('%s retires one whose owner its row security binds too', async (_, by) => {
    // No BYPASSRLS: a FORCEd table then refuses its own owner a look past the policy.
    await database.server.execute(raw(`alter role ${database.owner} nobypassrls`));
    try {
      const closed = `alter table ${month(-9)} enable row level security, force row level security`;
      await run(migrator, partition(-9, -9, -8), closed);
      expect((await maintain(by())).dropped).toEqual([month(-9)]);
      // And one that a run left detached.
      await run(migrator, partition(-9, -9, -8), closed);
      await expect(maintain(dying())).rejects.toThrow('the process died');
      expect((await maintain(by())).dropped).toEqual([month(-9)]);
    } finally {
      await database.server.execute(raw(`alter role ${database.owner} bypassrls`));
    }
  });

  test('one hung in again over months to come, after its mark, is kept with its rows, and said', async () => {
    const table = month(-9);
    await run(migrator, partition(-9, -9, -8));
    const at = start(5);
    // Between the mark and the detach, which goes by the name.
    const changing: ReservableClient = {
      query: (fragment) => migrator.query(fragment),
      one: (fragment) => migrator.one(fragment),
      reserve: () => (migrator as PostgresClient).reserve(),
      execute: async (fragment) => {
        await run(
          migrator,
          `alter table events detach partition ${table}`,
          `alter table events attach partition ${table} for values from ('${at}') to ('${start(6)}')`,
          `insert into events (id, at, kind, org_id) values (gen_random_uuid(), '${at}', 'x', gen_random_uuid())`,
        );
        return migrator.execute(fragment);
      },
    };
    const rows = (): Promise<unknown> => migrator.query(raw(`select kind from ${table}`));
    const refusal = await maintain(changing).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'X_MIGRATION_PARTITION_CHANGE' });
    expect(await rows()).toEqual([{ kind: 'x' }]);
    // Nor by any run after it, until somebody says that it is no partition to be retired.
    for (const [, by] of runs) await expect(maintain(by())).rejects.toBeInstanceOf(DbError);
    const line = /-c '([^']+)'/.exec(refusal instanceof DbError ? refusal.fix : '')?.[1] ?? '';
    await run(migrator, line);
    for (const [, by] of runs) expect(await maintain(by())).toEqual({ created: [], dropped: [] });
    expect(await rows()).toEqual([{ kind: 'x' }]);
    await run(migrator, `drop table ${table}`);
  });

  test('another one under the name by the time of the detach is kept, and said', async () => {
    const table = month(-9);
    await run(migrator, partition(-9, -9, -8));
    const swapping: ReservableClient = {
      query: (fragment) => migrator.query(fragment),
      one: (fragment) => migrator.one(fragment),
      reserve: () => (migrator as PostgresClient).reserve(),
      execute: async (fragment) => {
        await run(migrator, `drop table ${table}`, partition(-9, 5, 6));
        return migrator.execute(fragment);
      },
    };
    const refusal = await maintain(swapping).catch((error: unknown) => error);
    expect(refusal).toMatchObject({
      code: 'X_MIGRATION_PARTITION_CHANGE',
      fix: expect.stringMatching(
        new RegExp(`^psql "\\$DATABASE_URL" -c '\\\\d "public"."${table}"' `),
      ),
    });
    // The line it prints shows the range to attach it for again: the detach leaves it as a CHECK.
    const [kept] = await migrator.query<{ range: string }>(
      raw(
        `select pg_get_constraintdef(oid) as range from pg_constraint where conrelid = '${table}'::regclass and contype = 'c'`,
      ),
    );
    expect(kept?.range).toContain(start(5).slice(0, 10));
    await run(migrator, `drop table ${table}`);
  });

  test('one of another owner is retired by whoever has the right to, and kept by who has not', async () => {
    const other = `${database.name}_other`;
    const expired = [
      partition(-9, -9, -8),
      `alter table ${month(-9)} enable row level security, force row level security`,
    ];
    const owned = (to: string) => `alter function ${PARTITION_SIGNATURE} owner to ${to}`;
    const give = `alter table ${month(-9)} owner to ${other}`;
    await run(database.server, `create role ${other}`);
    try {
      await run(migrator, ...expired);
      await run(database.server, give);
      for (const by of [app, migrator]) {
        expect(await maintain(by)).toEqual({ created: [], dropped: [] });
      }
      expect((await maintain(database.server)).dropped).toEqual([month(-9)]);
      await run(migrator, ...expired);
      await run(database.server, give, owned('current_user'));
      expect((await maintain(app)).dropped).toEqual([month(-9)]);
    } finally {
      await run(
        database.server,
        owned(database.owner),
        `drop table if exists ${month(-9)}`,
        `drop role ${other}`,
      );
    }
  });

  test.each(runs)(
    '%s goes on over the partitions a renamed table has, by their bounds',
    async (_, by) => {
      const logs = { ...securedEvents, name: 'logs', table: 'logs' };
      const listed = (table: string) =>
        partitionSetupSql([
          { table, kind: 'timestamptz', unit: 'month', ahead: 2, keepMs: 40 * 86_400_000 },
        ]);
      await run(
        migrator,
        partition(-9, -9, -8),
        `create table events_archive partition of events for values from (minvalue) to ('${start(-20)}')`,
        // Named like one of the framework's, for another month than it holds: somebody's own.
        `create table events_p20010101 partition of events for values from ('${start(-20)}') to ('${start(-19)}')`,
        `drop table ${month(2)}`,
        'alter table events rename to logs',
        ...listed('logs'),
      );
      try {
        const swept = await maintainPartitions(by(), logs, now);
        expect(swept).toEqual({ created: [monthPartition('logs', now, 2)], dropped: [month(-9)] });
        expect(await partitionsOf(migrator, 'logs')).toEqual(
          [
            'events_archive',
            'events_p20010101',
            month(0),
            month(1),
            monthPartition('logs', now, 2),
          ].sort(),
        );
        expect(await maintainPartitions(by(), logs, now)).toEqual({ created: [], dropped: [] });
        // One a dead run left detached is still this table's: its mark says so, and its name does not.
        await run(migrator, partition(-9, -9, -8).replace('of events', 'of logs'));
        await expect(maintainPartitions(dying(), logs, now)).rejects.toThrow();
        expect((await maintainPartitions(by(), logs, now)).dropped).toEqual([month(-9)]);
      } finally {
        await run(migrator, 'alter table logs rename to events', ...listed('events'));
      }
    },
  );

  // Held after the run has listed it, so that the look before the drop is asked too.
  test.each(runs)(
    '%s keeps one that is marked for the table that had the name before',
    async (_, by) => {
      const table = month(-9);
      const there = async (): Promise<unknown> =>
        migrator.one(raw(`select to_regclass('${table}') is not null as there`));
      await run(migrator, partition(-9, -9, -8));
      await expect(maintain(dying())).rejects.toThrow();
      const [mark] = await migrator.query<{ text: string }>(
        raw(`select obj_description('${table}'::regclass, 'pg_class') as text`),
      );
      const marked = (text: string): string => `comment on table ${table} is '${text}'`;
      await run(
        migrator,
        ...(await partitionsOf(migrator, 'events')).map((name) => `drop table ${name}`),
        'alter table events rename to logs',
        'create table events (like logs) partition by range (at)',
      );
      try {
        expect((await maintain(by())).dropped).toEqual([]);
        expect(await there()).toEqual({ there: true });
        // One whose mark says no table, as the listing sees it, is the other table's by the drop.
        await run(migrator, marked((mark?.text ?? '').replace(/ of [0-9]+$/, '')));
        const outcome = await startedWhileHeld(database, [marked(mark?.text ?? '')], () =>
          maintain(by()),
        );
        expect(outcome).toEqual({ created: [], dropped: [] });
        expect(await there()).toEqual({ there: true });
      } finally {
        await run(migrator, 'drop table events', 'alter table logs rename to events');
      }
      expect((await maintain(by())).dropped).toEqual([table]);
    },
  );

  test.each(runs)(
    '%s keeps the rows past the end of a mark that was corrected while it waited',
    async (_, by) => {
      const table = month(-9);
      /** The mark for a range up to the month `to`, as the owner's run writes one. */
      const marked = (to: number): string =>
        `comment on table ${table} is '${retiringComment(start(to).slice(0, 19).replace('T', ' '))}'`;
      await run(
        migrator,
        partition(-9, -9, -6),
        `insert into events (id, at, kind, org_id) values (gen_random_uuid(), '${start(-7)}', 'x', gen_random_uuid())`,
        `alter table events detach partition ${table}`,
        marked(-6),
      );
      // The row is inside the range of the mark that was listed, and past the one that is there.
      const outcome = await startedWhileHeld(database, [marked(-8)], () => maintain(by()));
      expect(outcome).toBeInstanceOf(DbError);
      expect(String(outcome instanceof Error ? outcome.cause : '')).toContain(
        `range up to ${start(-8).slice(0, 10)}`,
      );
      expect(await migrator.query(raw(`select kind from ${table}`))).toEqual([{ kind: 'x' }]);
      await run(migrator, `drop table ${table}`);
    },
  );

  test('a session`s own DateStyle and TimeZone move no bound', async () => {
    const session = database.as(database.owner);
    await run(session, `set datestyle to 'SQL, DMY'`, `set timezone to 'Asia/Kolkata'`);
    await run(migrator, partition(-9, -9, 0), partition(-10, -10, -9));
    // In the last minute of the range, as UTC has it: five hours past the end that Kolkata reads.
    const last = new Date(Date.parse(start(-9)) - 60_000).toISOString();
    await run(
      migrator,
      `insert into events (id, at, kind, org_id) values (gen_random_uuid(), '${last}', 'x', gen_random_uuid())`,
    );
    expect(await maintain(session)).toEqual({ created: [], dropped: [month(-10)] });
    const [shown] = await session.query<{ at: string }>(
      raw(`select current_setting('datestyle') as at`),
    );
    expect(shown?.at).toBe('SQL, DMY');
  });

  test('one detached while the sweep waited is a table of its own, and is left alone', async () => {
    await run(migrator, partition(-1, -1, 0));
    const detach = [`alter table events detach partition ${month(-1)}`];
    expect(await startedWhileHeld(database, detach, () => maintain(app))).toEqual({
      created: [],
      dropped: [],
    });
    const [table] = await migrator.query(
      raw(`select relrowsecurity as closed from pg_class where relname = '${month(-1)}'`),
    );
    expect(table).toEqual({ closed: false });
    // Nor are the partitions of one that is partitioned itself closed: they went with it.
    await run(
      migrator,
      `drop table ${month(-1)}`,
      `${partition(-1, -1, 0)} partition by hash (id)`,
      `create table events_leaf partition of ${month(-1)} for values with (modulus 1, remainder 0)`,
    );
    await startedWhileHeld(database, detach, () => maintain(app));
    const [leaf] = await migrator.query(
      raw(`select relrowsecurity as closed from pg_class where relname = 'events_leaf'`),
    );
    expect(leaf).toEqual({ closed: false });
    // Nor does one that is gone by then end the run.
    await run(migrator, `drop table ${month(-1)}`, partition(-1, -1, 0));
    const drop = [`drop table ${month(-1)}`];
    expect(await startedWhileHeld(database, drop, () => maintain(app))).toEqual({
      created: [],
      dropped: [],
    });
  });
});
