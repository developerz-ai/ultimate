// Single responsibility: the schema dump holds no partition the calendar made. The same migrations,
// replayed on the last day of a month, the first of the next one and across a New Year, are the same
// bytes, and a database loaded from them has the partitions of the day it was LOADED. One a
// migration declares stays. The real embedded database, whose clock is this process's `Date`.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { calendarPartitions } from './calendar-partitions';
import { declaredSchema, diffSchema } from './drift';
import { generateMigration } from './generate';
import { monthPartition, partitionsOf } from './generate-partition-fixture';
import { introspectSchema } from './introspect';
import { introspectCatalog } from './introspect-catalog';
import type { Migration } from './migration-ledger';
import { applyScript, securedEvents, serverNow } from './partition-security-fixture';
import { pgliteClient } from './pglite';
import { renderSchemaDump, type SchemaDumpFile } from './schema-dump';
import { loadSchemaDump } from './schema-load';
import { raw } from './sql';

const PGLITE_BOOT_MS = 60_000;

const ROW_SECURITY = { enabled: true, tenants: [{ table: 'events', column: 'org_id' }] };
/** With row security: the function closes each partition it makes, which is a policy file of its own. */
const created = generateMigration({
  entities: [securedEvents],
  name: 'events',
  now: new Date('2026-11-01T00:00:00.000Z'),
  rowSecurity: ROW_SECURITY,
});

/** Three a person declared: one under the function's own name, one of another width, one attached. */
const DECLARED = `
  create table "events_p20250101" partition of "events"
    for values from ('2025-01-01 00:00:00+00') to ('2025-02-01 00:00:00+00');
  create table public.events_2024 partition of events
    for values from ('2024-01-01 00:00:00+00') to ('2025-01-01 00:00:00+00');
  create table events_p20250201 (like events including defaults including constraints);
  alter table events attach partition events_p20250201
    for values from ('2025-02-01 00:00:00+00') to ('2025-03-01 00:00:00+00');
`;
const HAND = ['events_2024', 'events_p20250101', 'events_p20250201'];
const migrations: readonly Migration[] = [
  created,
  {
    id: '20261102000000_by_hand',
    name: 'by hand',
    up: DECLARED,
    down: '',
    snapshot: created.snapshot,
  },
];

/** Each side of two midnights: a month's end, and a year's. */
const DAYS = [
  '2026-11-30T23:59:59.000Z',
  '2026-12-01T00:00:00.000Z',
  '2026-12-31T23:59:59.000Z',
  '2027-01-01T00:00:00.000Z',
];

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

describe('the schema dump · the calendar', () => {
  const client = pgliteClient();
  const reset = (): Promise<void> =>
    applyScript(client, 'drop schema public cascade; create schema public;');
  const dump = async (): Promise<readonly SchemaDumpFile[]> => {
    const catalog = await introspectCatalog({ client });
    return renderSchemaDump(catalog, {
      calendar: await calendarPartitions({ client, catalog, migrations, started: new Date() }),
    });
  };
  const replay = async (): Promise<readonly SchemaDumpFile[]> => {
    await reset();
    for (const { up } of migrations) await applyScript(client, up);
    return dump();
  };
  const file = (files: readonly SchemaDumpFile[], path: string): string | undefined =>
    files.find((entry) => entry.path === path)?.content;
  const months = async (): Promise<readonly string[]> => {
    const now = await serverNow(client);
    return [0, 1, 2].map((ahead) => monthPartition('events', now, ahead));
  };

  beforeEach(async () => {
    await client.execute(raw('select 1'));
  }, PGLITE_BOOT_MS);
  afterAll(() => client.close());

  test(
    'the same migrations are the same bytes on the last day of a month, on the first, and on 31 December',
    async () => {
      const dumps: (readonly SchemaDumpFile[])[] = [];
      const made = new Set<string>();
      for (const day of DAYS) {
        dumps.push(await on(day, replay));
        // The clock did move: each replay made the partitions of its own day.
        for (const name of await partitionsOf(client, 'events')) made.add(name);
      }
      expect([...made].filter((name) => !HAND.includes(name)).sort()).toEqual([
        'events_p20261101',
        'events_p20261201',
        'events_p20270101',
        'events_p20270201',
        'events_p20270301',
      ]);
      const [first = [], ...later] = dumps;
      for (const each of later) expect(each).toEqual(first);
      const text = first.map((entry) => `${entry.path}\n${entry.content}`).join('\n');
      expect(text).not.toMatch(/events_p202[67]/);
      expect(file(first, '04_tables/events.sql')).toContain(') partition by RANGE (at);');
    },
    PGLITE_BOOT_MS,
  );

  test('a partition a migration declares stays, whatever its name, and so does its rule', async () => {
    const files = await on('2026-12-31T23:59:59.000Z', replay);
    const table = file(files, '04_tables/events.sql') ?? '';
    expect(
      [...table.matchAll(/create table "(\w+)" partition of/g)].map((match) => match[1]),
    ).toEqual(HAND);
    expect(file(files, '11_partitions/events.sql')).toContain(
      `select "ultimate_maintain_partitions"('events', 'timestamptz', 'month', 2, null::bigint, now(), null::timestamptz);`,
    );
  });

  test(
    'loaded on another day, it has the partitions of that day, closed, and dumps back the same',
    async () => {
      const files = await on('2026-12-31T23:59:59.000Z', replay);
      await on('2027-05-09T12:00:00.000Z', async () => {
        await reset();
        await loadSchemaDump({ client, files });
        expect(await partitionsOf(client, 'events')).toEqual([...HAND, ...(await months())].sort());
        expect(await months()).toContain('events_p20270501');
        expect(await dump()).toEqual(files);
        // A row of the day goes in, and a role that may read but not bypass a policy does not find it
        // in its partition by name.
        await applyScript(
          client,
          `insert into events (id, at, kind, org_id) values (gen_random_uuid(), now(), 'k', gen_random_uuid());
           drop role if exists calendar_reader; create role calendar_reader;
           grant usage on schema public to calendar_reader;
           grant select on all tables in schema public to calendar_reader;`,
        );
        const rows = async (): Promise<number | undefined> =>
          (await client.one<{ n: number }>(raw('select count(*)::int as n from events_p20270501')))
            ?.n;
        expect(await rows()).toBe(1);
        await client.execute(raw('set role calendar_reader'));
        try {
          expect(await rows()).toBe(0);
        } finally {
          await client.execute(raw('reset role'));
        }
        const open = await client.query<{ name: string }>(
          raw(
            `select c.relname as name from pg_inherits h join pg_class c on c.oid = h.inhrelid
             where h.inhparent = 'events'::regclass and not (c.relrowsecurity and c.relforcerowsecurity) order by 1`,
          ),
        );
        // The function closes them all; the three declared after its call are as the migrations left them.
        expect(open.map((row) => row.name)).toEqual(HAND);
      });
    },
    PGLITE_BOOT_MS,
  );

  test('neither drift nor the next x db gen asks for a partition back, or to drop one', async () => {
    const files = await on('2026-12-31T23:59:59.000Z', replay);
    await on('2027-05-09T12:00:00.000Z', async () => {
      await reset();
      await loadSchemaDump({ client, files });
      const live = await introspectSchema({ client });
      expect(diffSchema(live, created.snapshot).differences).toEqual([]);
      const next = generateMigration({
        entities: [securedEvents],
        name: 'next',
        current: declaredSchema(migrations),
        rowSecurity: ROW_SECURITY,
      });
      expect(next.up).toBe('');
    });
  });
});
