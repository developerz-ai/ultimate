// Single responsibility: pin which partitions `schema-dump-partitions.ts` takes for the calendar's:
// the shape of the ones `partitionBy`'s function makes, of a table on that function's own list, that
// no migration names. Hand-built catalogs; the real database is `schema-dump-calendar.test.ts`'s.

import { describe, expect, test } from 'bun:test';
import { type CatalogDescription, type CatalogTable, emptyCatalog } from './catalog';
import {
  PARTITION_FUNCTION,
  type PartitionRegistration,
  partitionFunctionSql,
  registeredPartitions,
} from './partition-function';
import { partitionStatements, timelessCatalog } from './schema-dump-partitions';

const EVENTS: PartitionRegistration = {
  table: 'events',
  kind: 'timestamptz',
  unit: 'month',
  ahead: 2,
  keepMs: null,
};

const table = (name: string, more: Partial<CatalogTable> = {}): CatalogTable => ({
  name,
  unlogged: false,
  options: null,
  columns: [],
  constraints: [],
  sequences: [],
  replicaIdentity: { kind: 'default' },
  ...more,
});

const part = (name: string, from: string, to: string, of = 'events'): CatalogTable =>
  table(name, { partitionOf: { table: of, bound: `FOR VALUES FROM ('${from}') TO ('${to}')` } });

const catalog = (
  parts: readonly CatalogTable[],
  entries: readonly PartitionRegistration[] = [EVENTS],
  more: Partial<CatalogDescription> = {},
): CatalogDescription => ({
  ...emptyCatalog('public'),
  tables: [...entries.map((entry) => table(entry.table, { partitionBy: 'RANGE (at)' })), ...parts],
  functions: [
    { name: PARTITION_FUNCTION, arguments: '', definition: partitionFunctionSql(entries) },
  ],
  ...more,
});

/** The partitions that stay, by name. */
const kept = (from: CatalogDescription, ...ups: readonly string[]): readonly string[] =>
  timelessCatalog(
    from,
    ups.map((up) => ({ up })),
  )
    .catalog.tables.filter((each) => each.partitionOf !== undefined)
    .map((each) => each.name);

const DECEMBER = part('events_p20261201', '2026-12-01 00:00:00+00', '2027-01-01 00:00:00+00');

describe('registeredPartitions', () => {
  test('reads back the list the function was written with, whatever a table is named', () => {
    const entries = [
      { ...EVENTS, table: 'a$partitions$', keepMs: 86_400_000 },
      EVENTS,
      { ...EVENTS, table: "it's \\ here", unit: 'day' },
    ];
    expect(registeredPartitions(partitionFunctionSql(entries))).toEqual(entries);
  });

  test('any other function has none', () => {
    expect(registeredPartitions('create function add() returns int as $$ select 1 $$')).toEqual([]);
  });
});

describe('timelessCatalog', () => {
  test.each([
    ['day', part('events_p20261231', '2026-12-31', '2027-01-01')],
    ['week', part('events_p20261228', '2026-12-28', '2027-01-04')],
    ['month', part('events_p20261201', '2026-12-01', '2027-01-01')],
    ['year', part('events_p20260101', '2026-01-01', '2027-01-01')],
  ])('one %s across a New Year is the calendar’s', (unit, made) => {
    expect(kept(catalog([made], [{ ...EVENTS, unit }]))).toEqual([]);
  });

  test('a bound is an instant, in whatever zone the server prints it', () => {
    const printed = part('events_p20261201', '2026-12-01 05:30:00+05:30', '2026-12-31 19:00:00-05');
    expect(kept(catalog([printed]))).toEqual([]);
  });

  test('a renamed table keeps the partitions of its old name, and they are the calendar’s still', () => {
    const renamed = catalog(
      [part('events_p20261201', '2026-12-01', '2027-01-01', 'visits')],
      [{ ...EVENTS, table: 'visits' }],
    );
    expect(kept(renamed)).toEqual([]);
  });

  test('another width, another first day, a default and a partitioned one stay', () => {
    const others = [
      part('events_p20260101', '2026-01-01', '2027-01-01'),
      part('events_p20261101', '2026-12-01', '2027-01-01'),
      table('events_rest', { partitionOf: { table: 'events', bound: 'DEFAULT' } }),
      { ...DECEMBER, partitionBy: 'RANGE (at)' },
    ];
    expect(kept(catalog(others))).toEqual(others.map((each) => each.name));
  });

  test('a table that is on no list keeps its partitions: nothing would make them again', () => {
    const own = part('audit_p20261201', '2026-12-01', '2027-01-01', 'audit');
    const audit = table('audit', { partitionBy: 'RANGE (at)' });
    expect(kept(catalog([audit, own]))).toEqual(['audit_p20261201']);
    expect(kept({ ...catalog([DECEMBER]), functions: [] })).toEqual(['events_p20261201']);
  });

  test.each([
    ['quoted', `create table "events_p20261201" partition of "events" for values from (1) to (2)`],
    [
      'with its schema',
      'CREATE TABLE IF NOT EXISTS public.Events_P20261201 PARTITION OF events default',
    ],
    ['attached', 'alter table events attach partition only_here.events_p20261201 default'],
    [
      'in a do block',
      'do $$ begin create table events_p20261201 partition of events default; end $$',
    ],
  ])('one a migration declares stays: %s', (_how, up) => {
    expect(kept(catalog([DECEMBER]), up)).toEqual(['events_p20261201']);
  });

  test.each([
    ['a comment', '-- create table events_p20261201 partition of events default'],
    ['another statement', 'alter table if exists events_p20261201 set (fillfactor = 70)'],
    ['a detach', 'alter table events detach partition events_p20261201'],
  ])('named only by %s, it is not declared', (_how, up) => {
    expect(kept(catalog([DECEMBER]), up)).toEqual([]);
  });

  test('what hangs on one goes with it, and what hangs on the table stays', () => {
    const { catalog: left } = timelessCatalog(
      catalog([DECEMBER], [EVENTS], {
        indexes: ['events', 'events_p20261201'].map((on) => ({
          table: on,
          name: `${on}_idx`,
          definition: '',
        })),
        rowSecurity: ['events', 'events_p20261201'].map((on) => ({
          table: on,
          enabled: true,
          forced: true,
        })),
        unrendered: [
          { kind: 'rule', name: 'a', table: 'events_p20261201' },
          { kind: 'range type', name: 'b', table: null },
        ],
      }),
      [],
    );
    expect(left.indexes.map((each) => each.table)).toEqual(['events']);
    expect(left.rowSecurity.map((each) => each.table)).toEqual(['events']);
    expect(left.unrendered.map((each) => each.name)).toEqual(['b']);
  });
});

describe('partitionStatements', () => {
  const CALL = `select "${PARTITION_FUNCTION}"('events', 'timestamptz', 'month', 2, null::bigint, now(), null::timestamptz);`;
  const year = part('events_2024', '2024-01-01', '2025-01-01');
  const early = part('events_2024_early', '2024-01-01', '2024-02-01', 'events_2024');
  const security = (on: string, forced = true) => ({ table: on, enabled: true, forced });

  test('the call alone, for a table with no row security', () => {
    expect(partitionStatements(catalog([year]), EVENTS)).toEqual([CALL]);
  });

  test('each partition the migrations left open is opened again after it, a sub-partition too', () => {
    const rowSecurity = [security('events'), security('events_2024', false)];
    expect(partitionStatements(catalog([year, early], [EVENTS], { rowSecurity }), EVENTS)).toEqual([
      CALL,
      'alter table "events_2024" no force row level security;',
      'alter table "events_2024_early" no force row level security, disable row level security;',
    ]);
  });
});
