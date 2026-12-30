// The ledger's and the inbox's own statements over a real Postgres. Skips unless
// `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName } from '@ultimat3/core';
import { SQL } from 'bun';
import { postgresInboxStore, SQL_NOTIFY_INBOX_TABLE } from './inbox-pg';
import {
  postgresDeliveryLedger,
  SQL_NOTIFY_CLAIM_APART,
  SQL_NOTIFY_DELIVERIES_PURGE,
  SQL_NOTIFY_DELIVERIES_TABLE,
} from './ledger-pg';
import { placeApart } from './tenant-key';
import type { OwnedStores } from './tenant-key-fixture';
import { ownedByOrg } from './tenant-key-fixture';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_notify_tenant_live');
const DAY_MS = 86_400_000;

/** The claim of the release before, which names no org: what a pod of it sends during a deploy. */
const CLAIM_BEFORE = `
insert into x_notify_deliveries (notifier, key, recipient, channel, status, attempts, at, claim_id)
values ($1, $2, $3, $4, 'sending', 1, $5, $6::uuid)
on conflict (notifier, key, channel, coalesce(recipient, ''))
do update set attempts = x_notify_deliveries.attempts + 1, status = 'sending', at = excluded.at,
              claim_id = excluded.claim_id
where x_notify_deliveries.status <> 'sent'
  and (x_notify_deliveries.status <> 'sending' or x_notify_deliveries.at < $7)
returning attempts
`;

describe.skipIf(!hasPostgres)('live · postgres · two orgs under one key', () => {
  let admin: SQL;
  let sql: SQL;
  let stores: OwnedStores;

  beforeAll(async () => {
    admin = new SQL(url ?? '');
    await admin.unsafe(`drop database if exists ${PROBE_DB} with (force)`);
    await admin.unsafe(`create database ${PROBE_DB}`);
    const probe = new URL(url ?? '');
    probe.pathname = `/${PROBE_DB}`;
    sql = new SQL({ url: probe.toString(), max: 1 });
    // Twice: the boot applies it to a database that has it.
    for (const ddl of [SQL_NOTIFY_DELIVERIES_TABLE, SQL_NOTIFY_INBOX_TABLE]) {
      await sql.unsafe(ddl);
      await sql.unsafe(ddl);
    }
    const executor: PgExecutor = {
      query: async <R>(text: string, params: readonly unknown[]) =>
        (await sql.unsafe(text, [...params])) as R[],
    };
    const [ledger, inbox] = [
      postgresDeliveryLedger({ executor }),
      postgresInboxStore({ executor }),
    ];
    stores = {
      ledger,
      inbox,
      sweep: async (now) => {
        await ledger.purgeExpired(now.getTime());
        await inbox.purgeBefore({ unread: new Date(now.getTime() - DAY_MS) });
      },
    };
  });

  afterAll(async () => {
    await sql?.close();
    await admin?.unsafe(`drop database if exists ${PROBE_DB} with (force)`);
    await admin?.close();
  });

  ownedByOrg('postgres', () => stores);

  // One claim is several statements, and the sweep and another attempt of the org may come between any
  // two of them: a lapsed lease is two attempts at once.
  describe('a claim whose plain place a sweep empties meanwhile', () => {
    const at = new Date('2026-12-30T09:00:00Z');
    const now = new Date(at.getTime() + DAY_MS + 1);
    const executorWith = (before: (statement: number) => Promise<void>): PgExecutor => {
      let statement = 0;
      return {
        query: async <R>(text: string, params: readonly unknown[]) => {
          statement += 1;
          await before(statement);
          return (await sql.unsafe(text, [...params])) as R[];
        },
      };
    };

    for (const [sweptAt, claimedAt] of [
      [2, 2],
      [2, 3],
      [3, 3],
    ] as const) {
      test(`swept before statement ${sweptAt}, claimed before ${claimedAt}: one attempt owns it`, async () => {
        const claimOf = (tenant: string) => ({
          ...{ notifier: 'swept', key: `k${sweptAt}${claimedAt}`, channel: 'slack', tenant },
          recipient: null,
        });
        const { ledger, sweep } = stores;
        const first = await ledger.claim(claimOf('a'), at);
        if (first.outcome !== 'owned') return expect.unreachable('the first claim of the key');
        expect(await ledger.settle(claimOf('a'), 'sent', at, first.claimId)).toBe(true);
        const outcomes: string[] = [];
        const executor = executorWith(async (statement) => {
          if (statement === sweptAt) await sweep?.(now);
          if (statement !== claimedAt) return;
          outcomes.push((await ledger.claim(claimOf('b'), now)).outcome);
        });
        outcomes.push(
          (await postgresDeliveryLedger({ executor }).claim(claimOf('b'), now)).outcome,
        );
        expect(outcomes).toEqual(['owned', 'held']);
      });
    }

    test('a place found empty is claimed at once, not held for the reclaim window', async () => {
      const claimOf = (tenant?: string) => ({
        ...{ notifier: 'swept', key: 'free', recipient: null, channel: 'slack' },
        ...(tenant === undefined ? {} : { tenant }),
      });
      for (const [first, second] of [
        ['a', 'b'],
        [undefined, undefined],
      ]) {
        const answer = await stores.ledger.claim(claimOf(first), at);
        if (answer.outcome !== 'owned') return expect.unreachable('the first claim of the key');
        await stores.ledger.settle(claimOf(first), 'sent', at, answer.claimId);
        const executor = executorWith(async (statement) => {
          if (statement === 2) await stores.sweep?.(now);
        });
        const claimed = await postgresDeliveryLedger({ executor }).claim(claimOf(second), now);
        expect(claimed.outcome).toBe('owned');
        await sql.unsafe("delete from x_notify_deliveries where notifier = 'swept'");
      }
    });

    test('the sweep waits for a claim beside the row it is about to take', async () => {
      const plain = { notifier: 'swept', key: 'lock', recipient: null, channel: 'slack' };
      await stores.ledger.claim({ ...plain, tenant: 'a' }, at);
      const apart = placeApart('b', { key: plain.key, name: plain.channel });
      const probe = new URL(url ?? '');
      probe.pathname = `/${PROBE_DB}`;
      const other = new SQL({ url: probe.toString(), max: 1 });
      try {
        await other.unsafe("set lock_timeout = '50ms'");
        await sql.unsafe('begin');
        const claimed = await sql.unsafe(SQL_NOTIFY_CLAIM_APART, [
          ...[plain.notifier, apart.key, null, apart.name, now, crypto.randomUUID(), at, 'b'],
          ...[plain.key, plain.channel],
        ]);
        expect(claimed).toHaveLength(1);
        const sweep = async () => other.unsafe(SQL_NOTIFY_DELIVERIES_PURGE, [now, 1_000]);
        await expect(sweep()).rejects.toThrow('lock timeout');
        await sql.unsafe('commit');
        await sweep();
        expect(await stores.ledger.find({ ...plain, tenant: 'a' })).toBeUndefined();
        expect(await stores.ledger.find({ ...plain, tenant: 'b' })).toMatchObject({ attempts: 1 });
      } finally {
        await sql.unsafe('rollback');
        await other.close();
      }
    });
  });

  describe('beside a pod of the release before', () => {
    const at = new Date('2026-12-30T09:00:00Z');
    const later = (minutes: number) => new Date(at.getTime() + minutes * 60_000);
    const claimOf = (key: string, tenant: string) => ({
      ...{ notifier: 'rolling', key, recipient: null, channel: 'slack', tenant },
    });
    const attempt = async (key: string, tenant: string, end: 'sent' | 'failed', when = at) => {
      const { ledger } = stores;
      const answer = await ledger.claim(claimOf(key, tenant), when);
      if (answer.outcome === 'owned') {
        await ledger.settle(claimOf(key, tenant), end, when, answer.claimId);
      }
      return answer.outcome;
    };
    /** One attempt there; without `end` its pod is killed at it. */
    const before = async (key: string, when: Date, end?: 'sent') => {
      const id = crypto.randomUUID();
      const reclaim = new Date(when.getTime() - 300_000);
      const claim = ['rolling', key, null, 'slack', when, id, reclaim];
      expect(await sql.unsafe(CLAIM_BEFORE, claim)).toHaveLength(1);
      if (end === undefined) return;
      await sql.unsafe('update x_notify_deliveries set status = $1 where claim_id = $2::uuid', [
        ...[end, id],
      ]);
    };

    test('an org kept apart is not held by the plain row its last attempt died on', async () => {
      expect(await attempt('k1', 'a', 'failed')).toBe('owned');
      expect(await attempt('k1', 'b', 'failed')).toBe('owned');
      await before('k1', later(1));
      expect(await attempt('k1', 'b', 'sent', later(2))).toBe('owned');
      expect(await attempt('k1', 'b', 'sent', later(3))).toBe('sent');
      expect(await stores.ledger.find(claimOf('k1', 'b'))).toMatchObject({ status: 'sent' });
    });

    test('a delivery it made is known to whoever comes next, and not taken for the org before', async () => {
      expect(await attempt('k2', 'a', 'failed')).toBe('owned');
      await before('k2', later(1), 'sent');
      expect(await attempt('k2', 'b', 'sent', later(2))).toBe('sent');
    });
  });
});
