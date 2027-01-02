// Single responsibility: a partition is missing from the schema dump only if the call in it makes the
// very same one. Each case puts one thing on, under or beside a partition the calendar made, with SQL
// that does not name it, and asks on the real embedded database what the dump holds, and whether a
// database loaded from it in another month is that dump again.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { calendarPartitions } from './calendar-partitions';
import { generateMigration } from './generate';
import { partitionedEvents, partitionsOf } from './generate-partition-fixture';
import { introspectCatalog } from './introspect-catalog';
import {
  PARTITION_FUNCTION,
  partitionCallSql,
  partitionSetupSql,
  registeredPartitions,
} from './partition-function';
import { applyScript, securedEvents } from './partition-security-fixture';
import { pgliteClient } from './pglite';
import { renderSchemaDump, type SchemaDumpFile } from './schema-dump';
import { loadSchemaDump } from './schema-load';
import { raw } from './sql';

// A WASM compile plus an initdb, then two replays a case: a hang detector, not a budget.
setDefaultTimeout(60_000);
const NEW_YEARS_EVE = '2026-12-31T23:59:59.000Z';
const MAY = '2027-05-09T12:00:00.000Z';

const plain = generateMigration({ entities: [partitionedEvents('events')], name: 'events' }).up;
const guarded = generateMigration({
  entities: [securedEvents],
  name: 'events',
  rowSecurity: { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] },
}).up;

/** `statement` with the current month's partition for `%I`, as SQL that goes by the day writes it. */
const onThisMonth = (statement: string): string =>
  `do $$ begin execute format('${statement.replaceAll("'", "''")}', 'events_p' || to_char(date_trunc('month', now()), 'YYYYMMDD')); end $$;`;
/** A partition of `events` under a name put together from \`suffix\`, from one day to another. */
const made = (suffix: string, from: string, to: string): string =>
  `do $$ begin execute format('create table %I partition of events for values from (%L) to (%L)',
    'events_p' || '${suffix}', '${from} 00:00:00+00', '${to} 00:00:00+00'); end $$;`;

/** `body` with this process's clock, and so the embedded database's, standing at `instant`. */
async function on<T>(instant: string, body: () => Promise<T>): Promise<T> {
  const Outside = globalThis.Date;
  class Then extends Outside {
    static override now(): number {
      return Outside.parse(instant);
    }
  }
  globalThis.Date = Then as unknown as DateConstructor;
  try {
    return await body();
  } finally {
    globalThis.Date = Outside;
  }
}

describe('the schema dump · which partitions the calendar made', () => {
  const client = pgliteClient();
  // The role survives a public schema reset, so create it once for both cases.
  // The schema's default privileges do not survive the reset, so they stay in their own case.
  beforeAll(() => applyScript(client, 'create role dump_reader;'));
  afterAll(() => client.close());

  const reset = (): Promise<void> =>
    applyScript(client, 'drop schema public cascade; create schema public;');
  const dump = async (
    ups: readonly string[],
    started = new Date(),
  ): Promise<readonly SchemaDumpFile[]> => {
    const catalog = await introspectCatalog({ client });
    const migrations = ups.map((up) => ({ up }));
    return renderSchemaDump(catalog, {
      calendar: await calendarPartitions({ client, catalog, migrations, started }),
    });
  };
  const replay = async (ups: readonly string[]): Promise<readonly SchemaDumpFile[]> => {
    await reset();
    for (const up of ups) await applyScript(client, up);
    return dump(ups);
  };
  const content = (files: readonly SchemaDumpFile[], path: string): string =>
    files.find((entry) => entry.path === path)?.content ?? '';
  /** The partitions the dump creates by name. */
  const kept = (files: readonly SchemaDumpFile[]): readonly string[] =>
    files
      .filter((entry) => entry.path.startsWith('04_tables/'))
      .flatMap((entry) => [...entry.content.matchAll(/create table "(\w+)" partition of/g)])
      .map((match) => match[1] ?? '');
  /** What a database loaded from \`files\` in May is dumped as, and the partitions it has. */
  const loadedInMay = (files: readonly SchemaDumpFile[], ups: readonly string[], table: string) =>
    on(MAY, async () => {
      await reset();
      await loadSchemaDump({ client, files });
      return { files: await dump(ups), partitions: await partitionsOf(client, table) };
    });

  const THIS = 'events_p20261201';
  const ALL = [THIS, 'events_p20270101', 'events_p20270201'];
  const CASES: readonly (readonly [
    what: string,
    ups: readonly string[],
    stays: readonly string[],
  ])[] = [
    ['nothing of its own', [plain], []],
    ['nothing of its own, row security on', [guarded], []],
    [
      'rights every new table gets',
      [`alter default privileges in schema public grant select on tables to dump_reader; ${plain}`],
      [],
    ],
    [
      'a door open that the call closes, as an earlier release left it',
      [
        guarded,
        onThisMonth('alter table %I no force row level security, disable row level security'),
      ],
      [],
    ],
    ['an index', [plain, onThisMonth('create index on %I (kind)')], [THIS]],
    ['a check', [plain, onThisMonth("alter table %I add check (kind <> '')")], [THIS]],
    ['a policy', [guarded, onThisMonth('create policy own on %I using (true)')], [THIS]],
    [
      'row security and a policy, its table having none',
      [
        plain,
        onThisMonth('alter table %I enable row level security'),
        onThisMonth('create policy own on %I using (true)'),
      ],
      [THIS],
    ],
    [
      'the row security its table has lost',
      [guarded, 'alter table only events no force row level security, disable row level security;'],
      ALL,
    ],
    [
      'a trigger',
      [
        plain,
        'create function refuse() returns trigger language plpgsql as $$ begin return null; end $$;',
        onThisMonth(
          'create trigger own before update on %I for each row execute function refuse()',
        ),
      ],
      [THIS],
    ],
    ['a comment', [plain, onThisMonth("comment on table %I is 'mine'")], [THIS]],
    ['a right of its own', [plain, onThisMonth('grant select on %I to dump_reader')], [THIS]],
    ['a setting', [plain, onThisMonth('alter table %I set (fillfactor = 70)')], [THIS]],
    ['a view over it', [plain, onThisMonth('create view december as select id from %I')], [THIS]],
    [
      'a key into it',
      [
        plain,
        'create table notes (id uuid not null, at timestamptz not null);',
        onThisMonth('alter table notes add foreign key (id, at) references %I (id, at)'),
      ],
      [THIS],
    ],
    [
      'bounds from the middle of a month',
      [plain, made('20270315', '2027-03-15', '2027-04-15')],
      ['events_p20270315'],
    ],
    [
      'a month the call does not reach',
      [plain, made('20200101', '2020-01-01', '2020-02-01')],
      ['events_p20200101'],
    ],
    [
      'a name somebody gave it, which is not its first',
      [
        plain,
        onThisMonth('drop table %I'),
        `create table events_december partition of events for values from ('2026-12-01 00:00:00+00') to ('2027-01-01 00:00:00+00');
           alter table events_december rename to events_p20261201;`,
      ],
      [THIS],
    ],
    [
      'another name than the function gives',
      [
        plain,
        onThisMonth('drop table %I'),
        `do $$ begin execute format('create table %I partition of events for values from (%L) to (%L)',
             'events_' || to_char(now(), 'YYYY_MM'), '2026-12-01 00:00:00+00', '2027-01-01 00:00:00+00'); end $$;`,
      ],
      ['events_2026_12'],
    ],
  ];

  test.each(CASES)('%s', async (_what, ups, stays) => {
    const files = await on(NEW_YEARS_EVE, () => replay(ups));
    expect(kept(files)).toEqual(stays);
    const loaded = await loadedInMay(files, ups, 'events');
    expect(loaded.files).toEqual(files);
    expect(loaded.partitions).toEqual(
      [...stays, 'events_p20270501', 'events_p20270601', 'events_p20270701']
        .filter((name, at, all) => all.indexOf(name) === at)
        .sort(),
    );
  });

  test('what stays keeps what is on it', async () => {
    const files = await on(NEW_YEARS_EVE, () =>
      replay([
        plain,
        onThisMonth('create index own_idx on %I (kind)'),
        onThisMonth('alter table %I enable row level security'),
        onThisMonth('create policy own on %I using (true)'),
      ]),
    );
    expect(content(files, `05_indexes/${THIS}.sql`)).toContain('own_idx');
    expect(content(files, `10_policies/${THIS}.sql`)).toContain('enable row level security');
    expect(content(files, `10_policies/${THIS}.sql`)).toContain('create policy "own"');
  });

  test('a renamed table: its partitions have the old name, and are the calendar’s still', async () => {
    const visits = { table: 'visits', kind: 'timestamptz', unit: 'month', ahead: 2, keepMs: null };
    const ups = [
      plain,
      `alter table events rename to visits;\n${partitionSetupSql([visits]).join('\n')}`,
    ];
    const files = await on(NEW_YEARS_EVE, () => replay(ups));
    expect(kept(files)).toEqual([]);
    expect(await on(MAY, () => replay(ups))).toEqual(files);
    expect((await loadedInMay(files, ups, 'visits')).partitions).toEqual([
      'visits_p20270501',
      'visits_p20270601',
      'visits_p20270701',
    ]);
  });

  test('a lowered ahead writes the function again, and the replay still holds the first call', async () => {
    const events = { table: 'events', kind: 'timestamptz', unit: 'month', ahead: 0, keepMs: null };
    const ups = [plain, partitionSetupSql([events]).join('\n')];
    const files = await on(NEW_YEARS_EVE, () => replay(ups));
    expect(kept(files)).toEqual([]);
    expect(content(files, '11_partitions/events.sql')).toContain("'month', 2,");
    expect(await on(MAY, () => replay(ups))).toEqual(files);
  });

  test('where the server refuses the call, the dump has none and every partition', async () => {
    const ups = [
      plain,
      onThisMonth('drop table %I'),
      // A table of that name which is no partition: the function will not make one beside it.
      onThisMonth('create table %I (id uuid primary key)'),
    ];
    const files = await on(NEW_YEARS_EVE, () => replay(ups));
    expect(kept(files)).toEqual(['events_p20270101', 'events_p20270201']);
    expect(content(files, '11_partitions/events.sql')).toBe('');
    expect((await loadedInMay(files, ups, 'events')).partitions).toEqual([...kept(files)]);
  });

  // Dropped with the rest while the call was asked for, and back in its way in the dump: half of the
  // month, by hand, in place of the one the function made.
  test('a call that what stays is in the way of is not in the dump, which loads that day', async () => {
    const ups = [plain, onThisMonth('drop table %I'), made('20261215', '2026-12-15', '2027-01-01')];
    const stays = ['events_p20261215', 'events_p20270101', 'events_p20270201'];
    const files = await on(NEW_YEARS_EVE, () => replay(ups));
    expect(kept(files)).toEqual(stays);
    expect(content(files, '11_partitions/events.sql')).toBe('');
    await on(NEW_YEARS_EVE, async () => {
      await reset();
      await loadSchemaDump({ client, files });
      expect(await dump(ups)).toEqual(files);
    });
    expect(await partitionsOf(client, 'events')).toEqual(stays);
  });

  test('a month ahead of the call is there by name, in a later month too', async () => {
    const ups = [plain, made('20270601', '2027-06-01', '2027-07-01')];
    const files = await on(NEW_YEARS_EVE, () => replay(ups));
    expect(kept(files)).toEqual(['events_p20270601']);
    for (const day of [MAY, '2027-08-02T00:00:00.000Z']) {
      await on(day, async () => {
        await reset();
        await loadSchemaDump({ client, files });
      });
      expect(await partitionsOf(client, 'events')).toContain('events_p20270601');
    }
  });

  // The dump is what the migrations leave, a mistake in them included: with no dump about, the same
  // database refuses the same call, and the migrations do not run on that day either.
  test('a partition in the way of a later month is in the way without a dump too', async () => {
    const ups = [plain, made('20270315', '2027-03-15', '2027-04-15')];
    const files = await on(NEW_YEARS_EVE, () => replay(ups));
    const overlaps = /events_p202703(?:01|15)" would overlap partition "events_p202703(?:01|15)/;
    await on('2027-03-01T00:00:00.000Z', async () => {
      const call = partitionCallSql({
        table: 'events',
        kind: 'timestamptz',
        unit: 'month',
        ahead: 2,
      });
      await expect(client.query(raw(call))).rejects.toThrow(overlaps);
      await expect(replay(ups)).rejects.toThrow(overlaps);
      await reset();
      await expect(loadSchemaDump({ client, files })).rejects.toThrow(overlaps);
    });
  });

  test('a replay that runs past the end of the month leaves out the partitions of both', async () => {
    const files = await on(NEW_YEARS_EVE, () => replay([plain]));
    const late = async (): Promise<readonly SchemaDumpFile[]> => {
      const started = new Date(NEW_YEARS_EVE);
      return on('2027-01-01T00:00:01.000Z', () => dump([plain], started));
    };
    expect(await partitionsOf(client, 'events')).toEqual(ALL);
    expect(await late()).toEqual(files);
    // One table made before midnight, and the next month's partition after it.
    await on('2027-01-01T00:00:01.000Z', () =>
      client.query(
        raw(partitionCallSql({ table: 'events', kind: 'timestamptz', unit: 'month', ahead: 2 })),
      ),
    );
    expect(await partitionsOf(client, 'events')).toEqual([...ALL, 'events_p20270301']);
    expect(await late()).toEqual(files);
  });

  // The call of 31 March is refused, for the partition by hand holds the second half of that month. The
  // one a load makes is April's, which nothing is in the way of.
  test('a call refused for the day the replay began is no less the dump’s', async () => {
    const ups = [plain, made('20270315', '2027-03-15', '2027-04-01')];
    const april = '2027-04-01T00:00:01.000Z';
    const files = await on(april, () => replay(ups));
    expect(kept(files)).toEqual(['events_p20270315']);
    expect(content(files, '11_partitions/events.sql')).toContain("'month', 2,");
    const across = await on(april, () => dump(ups, new Date('2027-03-31T23:59:59.000Z')));
    expect(across).toEqual(files);
  });

  test('the look leaves the database as it was, what is on a partition included', async () => {
    const ups = [
      guarded,
      onThisMonth("comment on table %I is 'mine'"),
      onThisMonth('create index on %I (kind)'),
    ];
    const comment = () =>
      client.one<{ said: string | null }>(
        raw(`select obj_description('${THIS}'::regclass, 'pg_class') as said`),
      );
    await on(NEW_YEARS_EVE, async () => {
      await reset();
      for (const up of ups) await applyScript(client, up);
      const before = await introspectCatalog({ client });
      await dump(ups);
      expect(await introspectCatalog({ client })).toEqual(before);
    });
    expect(await comment()).toEqual({ said: 'mine' });
  });

  test('without a look at the calendar every partition is rendered', async () => {
    await on(NEW_YEARS_EVE, () => replay([plain]));
    const files = renderSchemaDump(await introspectCatalog({ client }));
    expect(kept(files)).toEqual(ALL);
    expect(files.some((file) => file.path.startsWith('11_partitions/'))).toBe(false);
  });

  test('a list is read from the function of ours alone: its name and its arguments', async () => {
    await on(NEW_YEARS_EVE, () => replay([plain]));
    const { functions } = await introspectCatalog({ client });
    const ours = functions.find((each) => each.name === PARTITION_FUNCTION);
    if (ours === undefined) return expect.unreachable('the migration writes the function');
    expect(registeredPartitions(ours)).toMatchObject([
      { table: 'events', unit: 'month', ahead: 2 },
    ]);
    expect(registeredPartitions({ ...ours, arguments: 'parent text' })).toEqual([]);
    expect(registeredPartitions({ ...ours, name: 'maintain' })).toEqual([]);
  });

  test('another function of that name, and a list that is none, register nothing', async () => {
    const other = (args: string, registry: string): string =>
      `create function ultimate_maintain_partitions(${args}) returns jsonb language plpgsql as $f$
declare
  registered jsonb := '${registry}'::jsonb -> parent;
begin return null; end $f$;`;
    const ours =
      'parent text, kind text, unit text, ahead integer, keep_ms bigint, instant timestamptz, since timestamptz';
    for (const registry of ['null', '[]', '{"events":null}', '{"events":{"kind":1}}', '{']) {
      for (const args of ['parent text', ours]) {
        const table = 'create table events (at date not null) partition by range (at);';
        const files = await replay([table, other(args, registry)]);
        expect(files.some((file) => file.path.startsWith('11_partitions/'))).toBe(false);
      }
    }
  });
});
