// Two writes of one org for one notification, with the other org's row swept away between them, on a
// real Postgres. A trigger holds a write exactly between its look and its insert, and an open
// transaction one that is not committed: the order is made, never hoped for. Skips unless
// `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import { SQL } from 'bun';
import { postgresInboxStore, SQL_NOTIFY_INBOX_TABLE } from './inbox-pg';
import { postgresDeliveryLedger, SQL_NOTIFY_DELIVERIES_TABLE } from './ledger-pg';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_notify_tenant_race_live');

/** Whoever writes to a place apart waits here for as long as `GATE` is held. */
const GATE = 4711;
const HOLD = `
create function hold_apart() returns trigger language plpgsql as $$
begin
  if new.key = '' then perform pg_advisory_xact_lock(${GATE}); end if;
  return new;
end $$;
create trigger hold before insert on x_notify_deliveries for each row execute function hold_apart();
create trigger hold before insert on x_notify_inbox for each row execute function hold_apart();
`;

const DAY_MS = 86_400_000;
const AT = new Date('2026-12-30T09:00:00Z');
const NOW = new Date(AT.getTime() + DAY_MS + 1);

/** One table, as the races see it: the same orders over each. */
interface Raced {
  /** The first org's row, a day old. */
  first(sql: SQL): Promise<unknown>;
  /** The second org's write: `true` where this one is to send, or its row is the one written. */
  second(sql: SQL): Promise<boolean>;
  sweep(sql: SQL): Promise<unknown>;
  /** Rows the second org has. */
  rows(sql: SQL): Promise<number>;
}

const executorOf = (sql: SQL): PgExecutor => ({
  query: async <R>(text: string, params: readonly unknown[]) =>
    (await sql.unsafe(text, [...params])) as R[],
});

const claimOf = (tenant: string) => ({
  ...{ notifier: 'weekly', key: 'week:52', recipient: 'ana', channel: 'sms', tenant },
});
const messageOf = (tenant: string, createdAt: Date) => ({
  ...{ recipient: 'ana', notifier: 'weekly', key: 'week:52', params: {} },
  ...{ createdAt, tenant },
});

const TABLES: Readonly<Record<'ledger' | 'inbox', Raced>> = {
  ledger: {
    async first(sql) {
      const ledger = postgresDeliveryLedger({ executor: executorOf(sql) });
      const answer = await ledger.claim(claimOf('a'), AT);
      if (answer.outcome !== 'owned') return expect.unreachable('the first claim of the key');
      await ledger.settle(claimOf('a'), 'sent', AT, answer.claimId);
    },
    async second(sql) {
      const answer = await postgresDeliveryLedger({ executor: executorOf(sql) }).claim(
        ...([claimOf('b'), NOW] as const),
      );
      // Never `sent`: nothing went out yet, and the one told so would tell nobody.
      expect(answer.outcome).not.toBe('sent');
      return answer.outcome === 'owned';
    },
    sweep: (sql) =>
      postgresDeliveryLedger({ executor: executorOf(sql) }).purgeExpired(NOW.getTime()),
    async rows(sql) {
      const [row] = await sql.unsafe(
        "select count(*)::int as n from x_notify_deliveries where tenant_id = 'b'",
      );
      return row.n;
    },
  },
  inbox: {
    first: (sql) => postgresInboxStore({ executor: executorOf(sql) }).add(messageOf('a', AT)),
    async second(sql) {
      const minted: string[] = [];
      const newId = () => {
        minted.push(crypto.randomUUID());
        return minted.at(-1) ?? '';
      };
      const store = postgresInboxStore({ executor: executorOf(sql), newId });
      const row = await store.add(messageOf('b', NOW));
      expect(row).toMatchObject({ notifier: 'weekly', key: 'week:52', createdAt: NOW });
      return minted.includes(row.id);
    },
    sweep: (sql) =>
      postgresInboxStore({ executor: executorOf(sql) }).purgeBefore({
        unread: new Date(NOW.getTime() - DAY_MS),
      }),
    async rows(sql) {
      const [row] = await sql.unsafe(
        "select count(*)::int as n from x_notify_inbox where tenant_id = 'b'",
      );
      return row.n;
    },
  },
};

describe.skipIf(!hasPostgres)('live · postgres · one org, two writes, and the sweep', () => {
  let admin: SQL;
  let gate: SQL;
  let one: SQL;
  let two: SQL;

  beforeAll(async () => {
    admin = new SQL({ url: url ?? '', max: 1 });
    // What a run that was cut off left on the server: its `afterAll` never came.
    await sweepProbeDatabases(executorOf(admin), PROBE_DB);
    await admin.unsafe(`create database ${PROBE_DB}`);
    const probe = new URL(url ?? '');
    probe.pathname = `/${PROBE_DB}`;
    const open = () => new SQL({ url: probe.toString(), max: 1 });
    [gate, one, two] = [open(), open(), open()];
    for (const ddl of [SQL_NOTIFY_DELIVERIES_TABLE, SQL_NOTIFY_INBOX_TABLE, HOLD]) {
      await gate.unsafe(ddl);
    }
  });

  beforeEach(async () => {
    // What a test that failed half-way still holds.
    await gate.unsafe('select pg_advisory_unlock_all()');
    await one.unsafe('rollback');
    await gate.unsafe('truncate x_notify_deliveries, x_notify_inbox');
  });

  afterAll(async () => {
    for (const sql of [gate, one, two]) await sql?.close();
    await admin?.unsafe(`drop database if exists ${PROBE_DB} with (force)`);
    await admin?.close();
  });

  /** Until `count` writes are waiting for a lock — a round trip per look, no timer. */
  const waiting = async (count: number): Promise<void> => {
    for (let look = 0; look < 2_000; look += 1) {
      const [row] = await admin.unsafe(
        `select count(*)::int as n from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'`,
        [PROBE_DB],
      );
      if (row.n >= count) return;
    }
    expect.unreachable(`${String(count)} writes were never waiting at once`);
  };
  const shut = () => gate.unsafe(`select pg_advisory_lock(${GATE})`);
  const open = () => gate.unsafe(`select pg_advisory_unlock(${GATE})`);

  for (const [name, table] of Object.entries(TABLES)) {
    test(`${name}: the plain place is freed and taken while a write is on its way to the other`, async () => {
      await table.first(gate);
      await shut();
      const slow = table.second(one);
      await waiting(1);
      expect(await table.sweep(gate)).toBe(1);
      const quick = await table.second(two);
      await open();
      expect([await slow, quick]).toEqual([false, true]);
      expect(await table.rows(gate)).toBe(1);
    });

    test(`${name}: two writes on their way apart at once`, async () => {
      await table.first(gate);
      await shut();
      const writes = [table.second(one), table.second(two)];
      await waiting(2);
      await open();
      expect((await Promise.all(writes)).toSorted()).toEqual([false, true]);
      expect(await table.rows(gate)).toBe(1);
    });

    for (const end of ['commit', 'rollback'] as const) {
      test(`${name}: a write apart is not committed when the plain place is freed: ${end}`, async () => {
        await table.first(gate);
        await one.unsafe('begin');
        expect(await table.second(one)).toBe(true);
        expect(await table.sweep(gate)).toBe(1);
        const next = table.second(two);
        await waiting(1);
        await one.unsafe(end);
        expect(await next).toBe(end === 'rollback');
        expect(await table.rows(gate)).toBe(1);
      });

      test(`${name}: a write to the freed place is not committed when one apart follows: ${end}`, async () => {
        await table.first(gate);
        await shut();
        const slow = table.second(two);
        await waiting(1);
        expect(await table.sweep(gate)).toBe(1);
        await one.unsafe('begin');
        expect(await table.second(one)).toBe(true);
        await open();
        await waiting(1);
        await one.unsafe(end);
        expect(await slow).toBe(end === 'rollback');
        expect(await table.rows(gate)).toBe(1);
      });
    }

    test(`${name}: the first org's own write is not committed when the second's comes`, async () => {
      await one.unsafe('begin');
      await table.first(one);
      const next = table.second(two);
      await waiting(1);
      await one.unsafe('commit');
      expect(await next).toBe(true);
      expect(await table.rows(gate)).toBe(1);
    });
  }
});
