// Every statement of this package, EXPLAIN ANALYZEd against a seeded inbox and ledger inside a
// transaction that is rolled back. A scan that reads past `READ_FLOOR`, or a purge that does not delete
// just its batch, fails it: both tables grow with all that was ever sent, and these statements run on
// every page load and every hour. The case table is held equal to the `SQL_*` the source declares.
// Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import { Glob, SQL } from 'bun';
import { SQL_NOTIFY_DIGESTS_TABLE } from './digest-pg';
import { SQL_NOTIFY_INBOX_TABLE } from './inbox-pg';
import { SQL_NOTIFY_DELIVERIES_TABLE } from './ledger-pg';
import { SQL_PUSH_DEVICES_TABLE } from './push-device-pg';
import { planned, SEED_STATEMENTS, SEEDED_FLOOR } from './statement-plans-fixture';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_notify_statement_plans_live');

const executorOf = (sql: SQL): PgExecutor => ({
  query: async <R>(text: string, params: readonly unknown[]) =>
    (await sql.unsafe(text, [...params])) as R[],
});

const TABLES = {
  SQL_NOTIFY_INBOX_TABLE,
  SQL_NOTIFY_DELIVERIES_TABLE,
  SQL_NOTIFY_DIGESTS_TABLE,
  SQL_PUSH_DEVICES_TABLE,
};

/**
 * The most rows one scan node may read, over its loops: a batch, and what a block range holds beside it.
 * Half the smallest seeded table, so a scan of any of them end to end is past it, and one that stops at
 * its limit is not.
 */
const READ_FLOOR = 10_000;

type Node = Readonly<Record<string, unknown>>;

const numberAt = (node: Node, key: string): number => Number(node[key] ?? 0);

/** Every scan of a seeded table under `node`, as `type on table (rows read)`, and the offending ones. */
function scansOf(node: Node, into: { seen: string[]; offending: string[] }): void {
  const relation = String(node['Relation Name'] ?? '');
  const type = String(node['Node Type']);
  if (relation in SEEDED_FLOOR && type !== 'ModifyTable') {
    const rows =
      numberAt(node, 'Actual Rows') +
      numberAt(node, 'Rows Removed by Filter') +
      numberAt(node, 'Rows Removed by Index Recheck');
    const read = rows * Math.max(1, numberAt(node, 'Actual Loops'));
    const line = `${type} on ${relation} ${String(node['Index Name'] ?? '')} (${read} rows read)`;
    into.seen.push(line);
    if (read > READ_FLOOR) into.offending.push(line);
  }
  const children = node['Plans'];
  if (Array.isArray(children)) for (const child of children) scansOf(child as Node, into);
}

describe.skipIf(!hasPostgres)(
  'live · postgres · every notify statement plans without a scan',
  () => {
    let admin: SQL;
    let sql: SQL;
    let now = 0;

    beforeAll(async () => {
      admin = new SQL(url ?? '');
      // What a run that was cut off left on the server: its `afterAll` never came.
      await sweepProbeDatabases(executorOf(admin), PROBE_DB);
      await admin.unsafe(`create database ${PROBE_DB}`);
      const probe = new URL(url ?? '');
      probe.pathname = `/${PROBE_DB}`;
      sql = new SQL({ url: probe.toString(), max: 1 });
      for (const ddl of Object.values(TABLES)) await sql.unsafe(ddl);
      for (const statement of SEED_STATEMENTS) await sql.unsafe(statement);
      const [clock] = await sql.unsafe('select (extract(epoch from now()) * 1000)::bigint as now');
      now = Number(clock.now);
    }, 120_000);

    afterAll(async () => {
      await sql?.close();
      await admin?.unsafe(`drop database if exists ${PROBE_DB} with (force)`);
      await admin?.close();
    });

    test('the case table names every statement the source declares, and only those', async () => {
      const declared: string[] = [];
      for await (const file of new Glob('*.ts').scan({ cwd: import.meta.dir })) {
        if (file.endsWith('.test.ts')) continue;
        const source = await Bun.file(`${import.meta.dir}/${file}`).text();
        for (const [, name = ''] of source.matchAll(/^export const (SQL_[A-Z0-9_]+)\b/gm)) {
          if (!(name in TABLES)) declared.push(name);
        }
      }
      expect(Object.keys(planned(0)).toSorted()).toEqual(declared.toSorted());
    });

    test('the seed is big enough that a scan is a defect, not a planner preference', async () => {
      for (const [table, floor] of Object.entries(SEEDED_FLOOR)) {
        const [rows] = await sql.unsafe(`select count(*)::int as n from ${table}`);
        expect(rows.n).toBeGreaterThanOrEqual(floor);
      }
    });

    for (const [name, { cases }] of Object.entries(planned(0))) {
      for (const [index, { label, deletes }] of cases.entries()) {
        test(`${name} · ${label}`, async () => {
          const statement = planned(now)[name] ?? expect.unreachable(name);
          const params = statement.cases[index]?.params ?? [];
          await sql.unsafe('begin');
          try {
            const [row] = await sql.unsafe(
              `explain (analyze, timing off, format json) ${statement.sql}`,
              [...params],
            );
            const [{ Plan: plan }] = row['QUERY PLAN'];
            const scans = { seen: [], offending: [] };
            scansOf(plan, scans);
            expect(scans).toEqual({ ...scans, offending: [] });
            if (deletes !== undefined) expect(numberAt(plan, 'Actual Rows')).toBe(deletes);
          } finally {
            await sql.unsafe('rollback');
          }
        }, 30_000);
      }
    }
  },
);
