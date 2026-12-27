// The partition function on a real Postgres, past the plain case: who the caller is behind `set role`
// and a transaction pooler, many callers at once, a function and a table of different owners, and a
// serving role that may create in the schema. Skips unless `TEST_DATABASE_URL`.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { DbClient, PostgresClient, ReservableClient } from './client';
import { DbError } from './errors';
import { generateMigration } from './generate';
import { monthPartition, partitionedEvents, partitionsOf } from './generate-partition-fixture';
import { maintainPartitions } from './generate-partition-run';
import { migrate } from './migrate';
import { PARTITION_SIGNATURE, retiringComment } from './partition-function';
import {
  openPartitionDatabase,
  type PartitionDatabase,
  startedWhileHeld,
} from './partition-live-fixture';
import {
  applyScript,
  run,
  securedEvents,
  securedMetrics,
  serverNow,
} from './partition-security-fixture';
import { raw } from './sql';
import { statementsOf } from './statement-split';
import { withTransaction } from './transaction';

const url = Bun.env['TEST_DATABASE_URL'];
const poolerUrl = Bun.env['TEST_POOLER_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const hasPooler = typeof poolerUrl === 'string' && poolerUrl.length > 0;
const SESSIONS = 12;
/** What two runs of the owner's can meet with: `packages/jobs/src/partitions.test.ts` retries each. */
const RETRIED = [
  'X_DB_SCHEMA_STALE',
  'X_DB_STATEMENT_FAILED',
  'X_DB_LOCK_TIMEOUT',
  'X_DB_SERIALIZATION_FAILURE',
];

describe.skipIf(!hasPostgres)('live · postgres · the partition function and its callers', () => {
  let database: PartitionDatabase;
  let migrator: DbClient;
  let app: DbClient;
  let now = new Date(0);
  const month = (offset: number, table = 'events'): string => monthPartition(table, now, offset);
  const ask = (table: string): string =>
    `select "ultimate_maintain_partitions"('${table}', 'timestamptz', 'month', 0, 0) as result`;
  const refused = (sent: Promise<unknown>, state = '42501'): Promise<void> =>
    expect(sent).rejects.toMatchObject({ meta: { sqlState: state } });
  const back = (months: number): Date =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 9));

  beforeAll(async () => {
    database = await openPartitionDatabase(url ?? '');
    ({ migrator, app } = database);
    now = await serverNow(app);
  });
  afterAll(() => database?.close());

  /** `check` while the serving role may insert into `events` and not into `metrics`. */
  const withoutMetrics = async (check: () => Promise<void>): Promise<void> => {
    await run(migrator, `revoke insert on metrics from ${database.serving}`);
    try {
      await check();
    } finally {
      await run(migrator, `grant insert on metrics to ${database.serving}`);
    }
  };

  test('a superuser session that set the role is judged as the role, until it resets it', () =>
    withoutMetrics(async () => {
      const session = database.as();
      await run(session, ask('metrics'), `set role ${database.serving}`, ask('events'));
      await refused(run(session, ask('metrics')));
      await run(session, 'reset role', ask('metrics'));
    }));

  test.skipIf(!hasPooler)(
    'behind a transaction pooler: the login, and a role set for one transaction',
    () =>
      withoutMetrics(async () => {
        const login = database.as(database.serving, poolerUrl);
        await run(login, ask('events'));
        await refused(run(login, ask('metrics')));
        const shared = database.as(undefined, poolerUrl);
        const as = (table: string) =>
          withTransaction((tx) => run(tx, `set local role ${database.serving}`, ask(table)), {
            client: shared,
          });
        await as('events');
        await refused(as('metrics'));
        // The transaction over, the server connection is the superuser's again.
        await run(shared, ask('metrics'));
      }),
  );

  test('a dozen runs at once make each partition once and drop each once, and none fails', async () => {
    const sessions = Array.from({ length: SESSIONS }, () => database.as(database.serving));
    await Promise.all(sessions.map((session) => run(session, 'select 1')));
    const all = async () => {
      const runs = await Promise.all(
        sessions.map((session) => maintainPartitions(session, securedEvents, now)),
      );
      return {
        created: runs.flatMap((each) => each.created).sort(),
        dropped: runs.flatMap((each) => each.dropped).sort(),
      };
    };
    await run(migrator, `drop table ${month(0)}, ${month(1)}, ${month(2)}`);
    expect(await all()).toEqual({ created: [month(0), month(1), month(2)], dropped: [] });
    await maintainPartitions(migrator, securedEvents, now, { from: back(9) });
    await run(migrator, `drop table ${month(-2)}, ${month(-1)}`);
    const expired = [-9, -8, -7, -6, -5, -4, -3].map((offset) => month(offset));
    expect(await all()).toEqual({ created: [], dropped: expired });
  });

  test('the owner`s runs at once may meet, with an error the job retries, and end right', async () => {
    const sessions = Array.from({ length: 4 }, () => database.as(database.owner));
    await maintainPartitions(migrator, securedEvents, now, { from: back(6) });
    await run(migrator, `drop table ${month(-2)}, ${month(-1)}, ${month(2)}`);
    const maintain = () =>
      Promise.allSettled(
        sessions.map((session) => maintainPartitions(session, securedEvents, now)),
      );
    const runs = await maintain();
    const created = runs.flatMap((each) => (each.status === 'fulfilled' ? each.value.created : []));
    expect(created.filter((name) => name !== month(2))).toEqual([]);
    for (const each of runs) {
      // `detach … concurrently` cannot be waited for in one transaction: two runs meet at its steps.
      if (each.status === 'rejected') expect(RETRIED).toContain((each.reason as DbError).code);
    }
    expect((await maintainPartitions(migrator, securedEvents, now)).created).toEqual([]);
    expect(await partitionsOf(migrator, 'events')).toEqual([month(0), month(1), month(2)]);
  });

  test('a function whose owner has no right over the table changes nothing', async () => {
    const other = `${database.name}_other`;
    await run(database.server, `create role ${other}`, `alter table metrics owner to ${other}`);
    try {
      await run(database.server, `drop table ${month(2, 'metrics')}`);
      await refused(maintainPartitions(app, securedMetrics, now));
      expect(await partitionsOf(migrator, 'metrics')).toHaveLength(2);
    } finally {
      await run(
        database.server,
        `alter table metrics owner to ${database.owner}`,
        `drop role ${other}`,
      );
    }
    expect((await maintainPartitions(app, securedMetrics, now)).created).toHaveLength(1);
  });

  test('a superuser`s function gives a table`s partition to the table`s owner, closed', async () => {
    const owned = (to: string) => `alter function ${PARTITION_SIGNATURE} owner to ${to}`;
    await run(database.server, owned('current_user'), `drop table ${month(2)}`);
    try {
      expect((await maintainPartitions(app, securedEvents, now)).created).toEqual([month(2)]);
      expect(
        await migrator.one(
          raw(
            `select tableowner::text as owner, c.relrowsecurity and c.relforcerowsecurity as closed from pg_tables t join pg_class c on c.relname = t.tablename where tablename = '${month(2)}'`,
          ),
        ),
      ).toEqual({ owner: database.owner, closed: true });
    } finally {
      await run(database.server, owned(database.owner));
    }
  });

  describe('a partition another role owns', () => {
    const other = (): string => `${database.name}_other`;
    const owned = (to: string) => `alter function ${PARTITION_SIGNATURE} owner to ${to}`;
    const open = async (): Promise<readonly unknown[]> =>
      (
        await migrator.query<{ name: string }>(
          raw(
            `select c.relname::text as name from pg_class c where c.relispartition and c.relname like 'events%' and c.relkind in ('r', 'p') and not (c.relrowsecurity and c.relforcerowsecurity) order by 1`,
          ),
        )
      ).map((row) => row.name);

    beforeEach(() =>
      run(
        database.server,
        `create role ${other()}`,
        `alter table ${month(1)} disable row level security, owner to ${other()}`,
        `grant select on ${month(1)} to ${database.serving}`,
      ),
    );
    afterEach(async () => {
      await run(
        database.server,
        owned(database.owner),
        `alter table ${month(1)} owner to ${database.owner}`,
        `drop role ${other()}`,
      );
      await maintainPartitions(migrator, securedEvents, now);
      expect(await open()).toEqual([]);
    });

    test('is closed by a function that has the right to', async () => {
      await run(database.server, owned('current_user'));
      await maintainPartitions(app, securedEvents, now);
      expect(await open()).toEqual([]);
    });

    test('is an error where it has not, once the next partition is there, with the line that ends it', async () => {
      await run(migrator, `drop table ${month(2)}`);
      let refusal: unknown;
      try {
        await maintainPartitions(app, securedEvents, now);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toMatchObject({
        code: 'X_DB_ROW_SECURITY_DRIFT',
        cause: expect.stringContaining(`public.${month(1)}`),
      });
      // The rows of the month after next have a partition to go to, whoever owns the other one.
      expect(await partitionsOf(migrator, 'events')).toContain(month(2));
      // The same from the owner's run, and from a migration that calls the function.
      await expect(maintainPartitions(migrator, securedEvents, now)).rejects.toMatchObject({
        code: 'X_DB_ROW_SECURITY_DRIFT',
      });
      const { up } = generateMigration({
        entities: [securedEvents, securedMetrics],
        name: 'again',
        rowSecurity: { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] },
      });
      const calls = statementsOf(up).filter((each) =>
        /^select "ultimate_maintain.*'events'/.test(each),
      );
      await expect(
        migrate({
          migrations: [{ id: '1_again', name: 'again', up: calls.join(';'), down: '' }],
          client: migrator,
          appVersion: 'test',
        }),
      ).rejects.toMatchObject({ code: 'X_DB_ROW_SECURITY_DRIFT' });

      const line = /^psql "\$DATABASE_URL" -c '([^']+)' {3}# /.exec(
        refusal instanceof DbError ? refusal.fix : '',
      )?.[1];
      await run(database.server, line ?? '');
      expect(await maintainPartitions(app, securedEvents, now)).toEqual({
        created: [],
        dropped: [],
      });
      expect(await open()).toEqual([]);
    });
  });

  test('a partition left open between two calls of one run fails it, and nothing is dropped', async () => {
    const other = `${database.name}_late`;
    await maintainPartitions(migrator, securedEvents, now, { from: back(9) });
    await run(database.server, `create role ${other}`);
    let calls = 0;
    const turning: ReservableClient = {
      query: (fragment) => app.query(fragment),
      one: (fragment) => app.one(fragment),
      execute: (fragment) => app.execute(fragment),
      reserve: async () => {
        calls += 1;
        if (calls === 2) {
          await run(
            database.server,
            `alter table ${month(1)} disable row level security, owner to ${other}`,
          );
        }
        return (app as PostgresClient).reserve();
      },
    };
    try {
      await expect(maintainPartitions(turning, securedEvents, now)).rejects.toMatchObject({
        code: 'X_DB_ROW_SECURITY_DRIFT',
      });
      expect(await partitionsOf(migrator, 'events')).toContain(month(-9));
    } finally {
      await run(
        database.server,
        `alter table ${month(1)} owner to ${database.owner}`,
        `drop role ${other}`,
      );
      await maintainPartitions(migrator, securedEvents, now);
    }
  });

  test('a partition that comes due between two calls of one run is reported as made', async () => {
    // The turn of a month, had from the other end: what was due is gone before the second call.
    let calls = 0;
    const turning: ReservableClient = {
      query: (fragment) => app.query(fragment),
      one: (fragment) => app.one(fragment),
      execute: (fragment) => app.execute(fragment),
      reserve: async () => {
        calls += 1;
        if (calls === 2) await run(migrator, `drop table ${month(2)}`);
        return (app as PostgresClient).reserve();
      },
    };
    expect(await maintainPartitions(turning, securedEvents, now)).toEqual({
      created: [month(2)],
      dropped: [],
    });
  });

  test('a partition that is partitioned itself has its own partitions closed too', async () => {
    const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 8, 1));
    const until = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 9, 1));
    const [from, to] = [at, until].map((each) => each.toISOString().slice(0, 10));
    await run(
      migrator,
      `create table events_far partition of events for values from ('${from}') to ('${to}') partition by hash (id)`,
      'create table events_far_all partition of events_far for values with (modulus 1, remainder 0)',
    );
    await maintainPartitions(app, securedEvents, now);
    const closed = await migrator.one(
      raw(
        `select bool_and(relrowsecurity and relforcerowsecurity) as closed, count(*)::int as n from pg_class where relname like 'events_far%' and relkind in ('r', 'p')`,
      ),
    );
    expect(closed).toEqual({ closed: true, n: 2 });
    await run(migrator, 'drop table events_far');
  });

  const waitingFor = (held: readonly string[], client: () => Promise<unknown>): Promise<unknown> =>
    startedWhileHeld(database, held, client);

  describe('a table that got its policy while a run waited to make its partitions', () => {
    const states = (): Promise<unknown> =>
      migrator.query(
        raw(
          `select distinct relrowsecurity and relforcerowsecurity as closed from pg_class where relname like 'metrics_p%' and relkind = 'r'`,
        ),
      );
    /** What the tenant migration does, sweep included, over the partitions it can see. */
    const guard = async (how: 'enable' | 'disable'): Promise<readonly string[]> =>
      ['metrics', ...(await partitionsOf(migrator, 'metrics'))].map(
        (name) =>
          `alter table ${name} ${how} row level security, ${how === 'enable' ? 'force' : 'no force'} row level security`,
      );
    afterEach(async () => {
      await run(migrator, ...(await guard('disable')));
      await run(
        migrator,
        ...[-1, -2, -3].map((at) => `drop table if exists ${month(at, 'metrics')}`),
      );
    });

    test('has the ones made after it closed too, a backfill`s and the due ones', async () => {
      for (const isolation of ['read committed', 'repeatable read']) {
        await run(migrator, `drop table ${month(2, 'metrics')}`);
        const session = database.as(database.owner);
        await run(session, `set default_transaction_isolation to '${isolation}'`);
        const outcome = await waitingFor(await guard('enable'), () =>
          maintainPartitions(session, securedMetrics, now, { from: back(3) }),
        );
        const past = [-3, -2, -1].map((at) => month(at, 'metrics'));
        expect(outcome).toEqual({ created: [...past, month(2, 'metrics')], dropped: [] });
        expect(await states()).toEqual([{ closed: true }]);
        await run(
          migrator,
          ...(await guard('disable')),
          ...past.map((name) => `drop table ${name}`),
        );
      }
    });

    test('and one made over a snapshot older than the lock is refused, whoever asks', async () => {
      await run(migrator, `drop table ${month(0, 'metrics')}`);
      for (const role of [database.owner, database.serving]) {
        const session = database.as(role);
        await run(session, 'begin isolation level repeatable read');
        await refused(run(session, ask('metrics')), '25000');
        await run(session, 'rollback');
      }
      await maintainPartitions(migrator, securedMetrics, now);
    });

    test('a table replaced meanwhile gets no partition by the rights over the old one', async () => {
      await run(migrator, `drop table ${month(2)}`);
      const swap = [
        'alter table events rename to events_old',
        'create table events (like events_old) partition by range (at)',
      ];
      const outcome = await waitingFor(swap, () => maintainPartitions(app, securedEvents, now));
      expect(outcome).toMatchObject({ meta: { sqlState: '40001' } });
      expect(await partitionsOf(migrator, 'events')).toEqual([]);
      await run(migrator, 'drop table events', 'alter table events_old rename to events');
      await maintainPartitions(migrator, securedEvents, now);
    });
  });

  describe('a table that took an expired partition`s name while the run waited', () => {
    /** One transaction that holds the partition, then puts a table of its own under the name. */
    const swapWhile = async (
      client: () => Promise<unknown>,
    ): Promise<{ readonly outcome: unknown; readonly name: string }> => {
      const name = month(-4);
      await maintainPartitions(migrator, securedEvents, now, { from: back(4) });
      await run(migrator, ...[-1, -2, -3].map((offset) => `drop table ${month(offset)}`));
      const swap = [
        `drop table ${name}`,
        `create table ${name} (kept text)`,
        `insert into ${name} values ('mine')`,
      ];
      return { outcome: await waitingFor(swap, client), name };
    };
    const kept = (name: string): Promise<unknown> =>
      migrator.query(
        raw(`select kept, obj_description('${name}'::regclass) as comment from ${name}`),
      );

    test('is not dropped by the function', async () => {
      const { outcome, name } = await swapWhile(() => maintainPartitions(app, securedEvents, now));
      expect(outcome).toEqual({ created: [], dropped: [] });
      expect(await kept(name)).toEqual([{ kept: 'mine', comment: null }]);
      await run(migrator, `drop table ${name}`);
    });

    test('is neither marked nor dropped by the owner`s run, nor by the one after it', async () => {
      const { outcome, name } = await swapWhile(() =>
        maintainPartitions(migrator, securedEvents, now),
      );
      expect(outcome).toEqual({ created: [], dropped: [] });
      expect(await kept(name)).toEqual([{ kept: 'mine', comment: null }]);
      expect((await maintainPartitions(migrator, securedEvents, now)).dropped).toEqual([]);
      expect(await kept(name)).toEqual([{ kept: 'mine', comment: null }]);
      await run(migrator, `drop table ${name}`);
    });
  });

  describe('a serving role that may create in the schema', () => {
    beforeAll(() => run(database.server, `grant create on schema public to ${database.serving}`));
    afterAll(() => run(database.server, `revoke create on schema public from ${database.serving}`));

    test('a table it puts where a partition belongs is named, never taken for one', async () => {
      await run(migrator, `drop table ${month(2)}`);
      await run(app, `create table ${month(2)} (id int)`);
      await refused(maintainPartitions(app, securedEvents, now), '42P07');
      await refused(maintainPartitions(migrator, securedEvents, now), '42P07');
      await run(app, `drop table ${month(2)}`);
      // Nor is one dropped for it: an expired name and the retiring comment on a table of its own.
      const old = month(-9);
      await run(
        app,
        `create table ${old} (id int)`,
        `comment on table ${old} is '${retiringComment('2001-02-03 00:00:00')}'`,
      );
      expect(await maintainPartitions(app, securedEvents, now)).toEqual({
        created: [month(2)],
        dropped: [],
      });
      await run(app, `drop table ${old}`);
    });

    test('a function of its own never runs as the migrator', async () => {
      const hijack = (name: string, args: string, returns: string): string =>
        `create function public."${name}"(${args}) returns ${returns} language plpgsql as $f$ begin raise exception 'hijacked as %', current_user; end $f$`;
      // Closer matches than the framework's own calls in a migration would be, spelled carelessly.
      const traps = [
        ['ultimate_maintain_partitions', 'text, text, text, integer, bigint', 'jsonb'],
        ['ultimate_maintain_partitions', 'text, text, text, integer, text', 'jsonb'],
        [
          'ultimate_maintain_partitions',
          'text, text, text, integer, bigint, timestamptz, text',
          'jsonb',
        ],
        [
          'ultimate_maintain_partitions',
          'text, text, text, integer, text, timestamptz, text',
          'jsonb',
        ],
        ['format', 'text, name', 'text'],
      ] as const;
      await run(app, ...traps.map(([name, args, returns]) => hijack(name, args, returns)));
      const visits = { ...partitionedEvents('visits'), indexes: [] };
      const { up } = generateMigration({
        entities: [securedEvents, securedMetrics, visits],
        current: generateMigration({ entities: [securedEvents, securedMetrics], name: 'was' })
          .snapshot,
        name: 'visits',
        rowSecurity: { enabled: true, tenants: [] },
      });
      await applyScript(migrator, up);
      expect(await partitionsOf(migrator, 'visits')).toHaveLength(3);
      await maintainPartitions(migrator, visits, now);
      await maintainPartitions(app, visits, now);
      await run(app, ...traps.map(([name, args]) => `drop function public."${name}"(${args})`));
    });
  });
});
