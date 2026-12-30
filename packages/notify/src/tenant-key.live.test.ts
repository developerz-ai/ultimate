// The ledger's and the inbox's own statements over a real Postgres. Skips unless
// `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName } from '@ultimat3/core';
import { SQL } from 'bun';
import { postgresInboxStore, SQL_NOTIFY_INBOX_TABLE } from './inbox-pg';
import { postgresDeliveryLedger, SQL_NOTIFY_DELIVERIES_TABLE } from './ledger-pg';
import type { OwnedStores } from './tenant-key-fixture';
import { ownedByOrg } from './tenant-key-fixture';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_notify_tenant_live');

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
    const ledger = postgresDeliveryLedger({ executor });
    stores = {
      ledger,
      inbox: postgresInboxStore({ executor }),
      sweep: (now) => ledger.purgeExpired(now.getTime()),
    };
  });

  afterAll(async () => {
    await sql?.close();
    await admin?.unsafe(`drop database if exists ${PROBE_DB} with (force)`);
    await admin?.close();
  });

  ownedByOrg('postgres', () => stores);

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
