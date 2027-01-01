// Single responsibility: a partition is missing from the schema dump only if the call in it makes the
// very same one. Each case puts one thing on, under or beside a partition the calendar made, with SQL
// that does not name it, and asks on the real embedded database what the dump holds, and whether a
// database loaded from it in another month is that dump again.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { calendarPartitions } from './calendar-partitions';
import { generateMigration } from './generate';
import { partitionedEvents, partitionsOf } from './generate-partition-fixture';
import { introspectCatalog } from './introspect-catalog';
import { partitionSetupSql } from './partition-function';
import { applyScript, securedEvents } from './partition-security-fixture';
import { pgliteClient } from './pglite';
import { renderSchemaDump, type SchemaDumpFile } from './schema-dump';
import { loadSchemaDump } from './schema-load';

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
  afterAll(() => client.close());

  const reset = (): Promise<void> =>
    applyScript(client, 'drop schema public cascade; create schema public;');
  const dump = async (ups: readonly string[]): Promise<readonly SchemaDumpFile[]> => {
    const catalog = await introspectCatalog({ client });
    const migrations = ups.map((up) => ({ up }));
    return renderSchemaDump(catalog, {
      calendar: await calendarPartitions({ client, catalog, migrations }),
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
      [
        `create role dump_reader; alter default privileges in schema public grant select on tables to dump_reader; ${plain}`,
      ],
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

  test('a month ahead of the call stays until the call makes it', async () => {
    const ups = [plain, made('20270601', '2027-06-01', '2027-07-01')];
    const files = await on(NEW_YEARS_EVE, () => replay(ups));
    expect(kept(files)).toEqual(['events_p20270601']);
    const loaded = await loadedInMay(files, ups, 'events');
    expect(loaded.partitions).toContain('events_p20270601');
    expect(kept(loaded.files)).toEqual([]);
  });

  test('without a look at the calendar every partition is rendered', async () => {
    await on(NEW_YEARS_EVE, () => replay([plain]));
    const files = renderSchemaDump(await introspectCatalog({ client }));
    expect(kept(files)).toEqual(ALL);
    expect(files.some((file) => file.path.startsWith('11_partitions/'))).toBe(false);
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
