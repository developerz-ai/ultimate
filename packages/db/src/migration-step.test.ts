// What `migrate()` and `rollback()` send for a `-- transaction: false` migration, on a recording
// client: no `BEGIN`, no `SET LOCAL`, the statements one at a time, the INVALID-leftover lookup in
// front of each named concurrent build, and the ledger write LAST. And the refusal a concurrent
// statement earns in a migration that would run inside a transaction. A real engine applying all
// of it is `concurrent-index-embedded.test.ts`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { type DbClient, setDbClient } from './client';
import { DbError } from './errors';
import { type RecordingClient, recordingClient } from './fake';
import { type Migration, migrate, rollback } from './migrate';
import { applyMigrationStep } from './migration-step';
import { giveViewGrantsSql, keepViewGrantsSql } from './view-grants';

const outside: Migration = {
  id: '20261031120000_index_status',
  name: 'index status',
  up:
    '-- transaction: false\n' +
    'create index concurrently if not exists "runs_status_idx" on "runs" ("status");\n' +
    'drop index concurrently if exists "runs_old_idx";',
  down:
    'create index concurrently if not exists "runs_old_idx" on "runs" ("old");\n' +
    'drop index concurrently if exists "runs_status_idx";',
};

let client: RecordingClient;

beforeEach(() => {
  client = recordingClient();
  setDbClient(client);
}); // The ambient client is process state: left installed, the next file on a shared worker
// starts with this file's fake as its `db()`.
afterEach(() => setDbClient(undefined));

const position = (match: string): number => client.texts.findIndex((text) => text.includes(match));
/** Every transaction it opened, whatever the isolation level is spelled as. */
const begins = (): readonly string[] => client.texts.filter((text) => /^begin\b/i.test(text));

describe('unit · a `-- transaction: false` migration', () => {
  test('applies statement by statement, outside a transaction, and records itself last', async () => {
    const report = await migrate({ migrations: [outside], appVersion: 'test', client });

    expect(report.applied.map((each) => each.id)).toEqual([outside.id]);
    expect(begins()).toEqual([]);
    expect(client.texts).not.toContain('COMMIT');
    // `lock_timeout` would turn the build's long-but-harmless wait for old transactions into an
    // INVALID index; the concurrent forms queue no read and no write, so none is set.
    expect(client.texts.some((text) => text.includes('lock_timeout'))).toBe(false);
    const build = position('create index concurrently if not exists "runs_status_idx"');
    const drop = position('drop index concurrently if exists "runs_old_idx"');
    const ledger = position('insert into x_migrations');
    expect(build).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(build);
    // The ledger row only after the last statement succeeded: a step that failed half-way has no
    // row, and re-running it is safe because every statement in it is `if [not] exists`.
    expect(ledger).toBeGreaterThan(drop);
  });

  test('looks up the build it is about to run, and leaves a VALID index alone', async () => {
    client.on(/pg_index/, { rows: [{ valid: true }] });
    await migrate({ migrations: [outside], appVersion: 'test', client });

    const lookup = client.statements.find((each) => each.text.includes('to_regclass'));
    // The name exactly as the statement spells it — what `to_regclass` resolves.
    expect(lookup?.values).toEqual(['"runs_status_idx"']);
    expect(position('to_regclass')).toBeLessThan(position('create index concurrently'));
    expect(client.texts.filter((text) => text.startsWith('drop index concurrently'))).toEqual([
      'drop index concurrently if exists "runs_old_idx"',
    ]);
  });

  test('drops an INVALID leftover concurrently, right before building it again', async () => {
    client.on(/pg_index/, { rows: [{ valid: false }] });
    await migrate({ migrations: [outside], appVersion: 'test', client });

    const leftover = position('drop index concurrently if exists "runs_status_idx"');
    expect(leftover).toBeGreaterThan(position('to_regclass'));
    expect(leftover).toBeLessThan(position('create index concurrently'));
  });

  test('a rollback reverses it outside a transaction too — the marker on `up` governs `down`', async () => {
    client.on(/from x_migrations/, {
      rows: [
        {
          id: outside.id,
          name: outside.name,
          checksum: 'x',
          applied_at: '2026-10-31T12:00:00.000Z',
          app_version: 'test',
          duration_ms: 1,
        },
      ],
    });
    const reverted = await rollback({ migrations: [outside], client });

    expect(reverted).toEqual([outside.id]);
    expect(begins()).toEqual([]);
    const rebuilt = position('create index concurrently if not exists "runs_old_idx"');
    expect(rebuilt).toBeGreaterThan(-1);
    expect(position('delete from x_migrations')).toBeGreaterThan(rebuilt);
  });
});

describe('unit · the rebuild of a view in such a step', () => {
  const rebuild = (
    made = 'create view "totals" as select 1 as one;',
    after = '',
    names: readonly string[] = ['totals'],
  ): Migration => ({
    id: '20261227120000_totals',
    name: 'totals',
    up: [
      '-- transaction: false',
      'alter table "runs" add column "a" text;',
      keepViewGrantsSql(names),
      `drop view if exists "${names[0]}";`,
      made,
      giveViewGrantsSql(names),
      after,
      'alter table "runs" add column "b" text;',
    ].join('\n'),
    down: '',
  });
  const sent = (): readonly string[] =>
    client.texts
      .filter(
        (text) => !/set local|pg_|x_migrations|notify/i.test(text) || text.includes('$grants$'),
      )
      .map((text) => (text.includes('$grants$') ? 'grants' : text.split(' ', 3).join(' ')));

  // A revoke that is committed between the two blocks was given back by the second.
  test('is one transaction, from what reads the grants to what gives them again', async () => {
    await migrate({ migrations: [rebuild()], appVersion: 'test', client });
    const at = sent().indexOf('grants');
    expect(
      sent()
        .slice(at - 1, at + 5)
        .map((text) => text.toUpperCase().split(' ')[0]),
    ).toEqual(['BEGIN', 'GRANTS', 'DROP', 'CREATE', 'GRANTS', 'COMMIT']);
    // The two around it are transactions of their own, as before.
    expect(begins()).toHaveLength(3);
  });

  // Its unique index is built over the new rows: refused there, the old view was gone already.
  test('has the indexes of the view in it, and no other statement after the rights', async () => {
    const view = 'create materialized view "totals" as select 1 as one with no data;';
    for (const [after, count] of [
      [
        'create unique index "totals_one_key" on "totals" ("one");\ncreate index on only totals (one);',
        2,
      ],
      [
        'create index "runs_a_idx" on "runs" ("a");\ncreate index "totals_one" on "totals" ("one");',
        0,
      ],
      ['create index concurrently "totals_one" on "totals" ("one");', 0],
    ] as const) {
      client.reset();
      await migrate({ migrations: [rebuild(view, after)], appVersion: 'test', client });
      const at = sent().lastIndexOf('grants') + 1;
      const next = sent()
        .slice(at)
        .findIndex((text) => /^commit/i.test(text));
      expect([after, next]).toEqual([after, count]);
    }
  });

  test('knows the view by its name, behind a guard, in quotes or with its schema', async () => {
    for (const [made, over] of [
      ['if not exists totals', 'totals'],
      ['IF NOT EXISTS "totals"', '"totals"'],
      ['if not exists public."totals"', 'public.totals'],
      ['"if"', '"if"'],
    ]) {
      client.reset();
      const view = `create materialized view ${made} as select 1 as one with no data;`;
      const index = `create unique index "totals_one_key" on ${over} ("one");`;
      const name = made === '"if"' ? 'if' : 'totals';
      await migrate({ migrations: [rebuild(view, index, [name])], appVersion: 'test', client });
      const at = sent().lastIndexOf('grants') + 1;
      const next = sent().slice(at, at + 2);
      expect([made, ...next.map((text) => text.toLowerCase())]).toEqual([
        made,
        'create unique index',
        'commit',
      ]);
    }
  });

  // A unique index that another schema's view refuses took the rebuild of this one back with it.
  test('has no index of a view of the name in another schema, however each is written', async () => {
    for (const [made, over, isIn, found] of [
      ['public.totals', 'app.totals', false],
      ['totals', 'app.totals', false],
      ['totals', 'public.totals', true],
      ['app.totals', 'totals', false],
      ['app.totals', 'totals', false, 'public'],
      // `public, app` on the path, and none of the name in the first.
      ['app.totals', 'totals', true, 'app'],
      ['"public"."totals"', 'totals', true],
      ['public.totals', 'totals', true, 'app'],
    ] as const) {
      client.reset();
      client.on('current_schema', { rows: [{ at: 'public' }] });
      client.on('relnamespace', { rows: found === undefined ? [] : [{ at: found }] });
      const view = `create materialized view ${made} as select 1 as one with no data;`;
      const index = `create unique index "totals_one_key" on ${over} ("one");`;
      await migrate({ migrations: [rebuild(view, index)], appVersion: 'test', client });
      const next = sent()[sent().lastIndexOf('grants') + 1]?.toLowerCase();
      expect([made, over, next]).toEqual([made, over, isIn ? 'create unique index' : 'commit']);
    }
  });

  test('names the statement of it that the server refuses, at its line', async () => {
    const refusing: DbClient = {
      query: (fragment) => client.query(fragment),
      one: (fragment) => client.one(fragment),
      execute: async (fragment) => {
        if (!fragment.text.startsWith('create view')) return client.execute(fragment);
        throw new DbError({ code: 'X_DB_STATEMENT_FAILED', cause: 'no', fix: 'x db migrate' });
      },
    };
    const { id, up } = rebuild();
    const line = up.split('\n').findIndex((each) => each.startsWith('create view')) + 1;
    await expect(
      migrate({ migrations: [rebuild()], appVersion: 'test', client: refusing }),
    ).rejects.toMatchObject({ meta: { id, line } });
  });

  test('is refused before its first statement where one inside it takes no transaction', async () => {
    const id = rebuild().id;
    const build = 'create index concurrently "runs_a_idx" on "runs" ("a");';
    for (const between of [build, 'vacuum "runs";']) {
      const refused = await migrate({
        migrations: [rebuild(between)],
        appVersion: 'test',
        client,
      }).catch((error: unknown) => error);
      expect(refused).toMatchObject({
        code: 'X_MIGRATION_CONCURRENT_IN_TRANSACTION',
        meta: { id },
      });
      expect(String((refused as { fix: string }).fix)).toContain(
        `packages/db/migrations/${id}.sql`,
      );
      expect(client.texts.some((text) => text.includes('"runs"'))).toBe(false);
      expect((refused as { fix: string }).fix).toContain('x db migrate');
      // On the way back it is the other half of the file, and the other command.
      const { up } = outside;
      const script = rebuild(between).up;
      const back = await applyMigrationStep(client, {
        id,
        up,
        script,
        lockTimeoutMs: 0,
        record: async () => {},
      }).catch((error: unknown) => error);
      expect((back as { fix: string }).fix).toContain('under -- down');
      expect((back as { fix: string }).fix).toContain('x db rollback');
      expect((back as { fix: string }).fix).not.toContain('x db migrate');
    }
  });
});

describe('unit · a statement in the step that is NOT a concurrent build', () => {
  test('runs in a short transaction of its own, under the migration lock_timeout', async () => {
    // `alter table … drop constraint` takes ACCESS EXCLUSIVE: unbounded, it would queue every
    // read and write of the table behind one long reader. The concurrent builds around it keep
    // running without a bound, outside any transaction.
    const contract: Migration = {
      id: '20261031120000_drop_key',
      name: 'drop key',
      up:
        '-- transaction: false\n' +
        'create unique index concurrently if not exists "runs_bank_key" on "runs" ("bank");\n' +
        'alter table "runs" drop constraint if exists "runs_ref_key";\n' +
        'drop index concurrently if exists "runs_ref_key";',
      down: '',
    };
    await migrate({ migrations: [contract], appVersion: 'test', client, lockTimeoutMs: 3_000 });

    const begin = client.texts.indexOf('BEGIN ISOLATION LEVEL READ COMMITTED');
    const timeout = position('SET LOCAL lock_timeout = 3000');
    const alter = position('drop constraint if exists "runs_ref_key"');
    const commit = client.texts.indexOf('COMMIT');
    const drop = position('drop index concurrently if exists "runs_ref_key"');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(timeout).toBeGreaterThanOrEqual(0);
    expect(alter).toBeGreaterThanOrEqual(0);
    expect(commit).toBeGreaterThanOrEqual(0);
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(begin).toBeGreaterThan(position('create unique index concurrently'));
    expect([begin, timeout, alter, commit]).toEqual(
      [...[begin, timeout, alter, commit]].sort((a, b) => a - b),
    );
    expect(commit).toBeLessThan(drop);
    expect(
      client.texts.filter((text) => text === 'BEGIN ISOLATION LEVEL READ COMMITTED'),
    ).toHaveLength(1);
  });

  test('a statement Postgres forbids in a transaction (VACUUM) still runs autocommitted', async () => {
    // Only an `alter table` takes the bounded transaction: a hand-written `vacuum` or
    // `create database` under the marker would fail with 25001 inside BEGIN.
    const maintenance: Migration = {
      id: '20261031130000_vacuum',
      name: 'vacuum',
      up: '-- transaction: false\nvacuum "runs";',
      down: '',
    };
    await migrate({ migrations: [maintenance], appVersion: 'test', client, lockTimeoutMs: 3_000 });

    expect(position('vacuum "runs"')).toBeGreaterThanOrEqual(0);
    expect(begins()).toEqual([]);
    expect(client.texts.some((text) => text.includes('lock_timeout'))).toBe(false);
  });

  test('CLUSTER of one table keeps the bounded transaction; a bare CLUSTER autocommits', async () => {
    const one: Migration = {
      id: '20261031150000_cluster_one',
      name: 'cluster one',
      up: '-- transaction: false\ncluster "runs" using "runs_status_idx";',
      down: '',
    };
    await migrate({ migrations: [one], appVersion: 'test', client, lockTimeoutMs: 3_000 });
    const begin = client.texts.indexOf('BEGIN ISOLATION LEVEL READ COMMITTED');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(position('SET LOCAL lock_timeout = 3000')).toBeGreaterThan(begin);

    client = recordingClient();
    setDbClient(client);
    const all: Migration = {
      id: '20261031150001_cluster_all',
      name: 'cluster all',
      up: '-- transaction: false\ncluster;',
      down: '',
    };
    await migrate({ migrations: [all], appVersion: 'test', client, lockTimeoutMs: 3_000 });
    expect(begins()).toEqual([]);
  });

  test('a blocking statement that is not an alter table (DROP TABLE) keeps the bounded transaction', async () => {
    const drop: Migration = {
      id: '20261031140000_drop_old',
      name: 'drop old',
      up: '-- transaction: false\ndrop table if exists "runs_old";',
      down: '',
    };
    await migrate({ migrations: [drop], appVersion: 'test', client, lockTimeoutMs: 3_000 });

    const begin = client.texts.indexOf('BEGIN ISOLATION LEVEL READ COMMITTED');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(position('SET LOCAL lock_timeout = 3000')).toBeGreaterThan(begin);
    expect(position('drop table if exists "runs_old"')).toBeGreaterThan(begin);
  });
});

describe('unit · a concurrent statement in a transactional migration', () => {
  test('is refused before BEGIN, naming the migration and the marker', async () => {
    const inside: Migration = {
      id: '20261031120000_hand_written',
      name: 'hand written',
      up: 'create index concurrently "runs_bank_idx" on "runs" ("bank");',
      down: 'drop index concurrently "runs_bank_idx";',
    };

    const refusal = await migrate({ migrations: [inside], appVersion: 'test', client }).then(
      () => undefined,
      (error: unknown) => error as { code?: string; cause?: string; fix?: string },
    );

    expect(refusal?.code).toBe('X_MIGRATION_CONCURRENT_IN_TRANSACTION');
    expect(refusal?.cause).toContain('20261031120000_hand_written');
    expect(refusal?.cause).toContain('create index concurrently "runs_bank_idx"');
    expect(refusal?.fix).toBe(
      "sed -i '1i -- transaction: false' packages/db/migrations/20261031120000_hand_written.sql" +
        '   # before it is applied — or move the statement into a migration of its own',
    );
    expect(begins()).toEqual([]);
    expect(client.texts.some((text) => text.includes('create index'))).toBe(false);
    expect(client.texts.some((text) => text.includes('insert into x_migrations'))).toBe(false);
  });

  test('an id a shell would read is left out of the command', async () => {
    const hostile: Migration = {
      id: '20261031120000_$(touch pwned)',
      name: 'x',
      up: 'drop index concurrently "runs_bank_idx";',
      down: '',
    };
    const refusal = await migrate({ migrations: [hostile], appVersion: 'test', client }).then(
      () => undefined,
      (error: unknown) => error as { code?: string; fix?: string },
    );

    expect(refusal?.code).toBe('X_MIGRATION_CONCURRENT_IN_TRANSACTION');
    expect(refusal?.fix).not.toContain('$(');
    expect(refusal?.fix).toContain('packages/db/migrations/<id>.sql');
  });
});
