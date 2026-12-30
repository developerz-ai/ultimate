// The SMS key of a run that 33.4 began, over a real ledger and its sweep: the row that decided the
// first attempt's key may be gone at the next. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases, userActor } from '@ultimat3/core';
import { memoryStepStore, resetJobs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { SQL } from 'bun';
import { installNotifyStores, resetNotifyStores } from './adapter';
import type { PostgresDeliveryLedger } from './ledger-pg';
import { postgresDeliveryLedger, SQL_NOTIFY_DELIVERIES_TABLE } from './ledger-pg';
import { notifier } from './notifier';
import { driver, START } from './notify-fixture';
import { smsChannel, smsIdempotencyKey } from './sms-channel';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_notify_upgrade_live');

const executorOf = (sql: SQL): PgExecutor => ({
  query: async <R>(text: string, params: readonly unknown[]) =>
    (await sql.unsafe(text, [...params])) as R[],
});
const HOUR_MS = 3_600_000;

type Week = { orgId: string; week: string };

afterEach(() => {
  resetNotifyStores();
  resetJobs();
});

describe.skipIf(!hasPostgres)('live · postgres · an SMS of a run the release before began', () => {
  let admin: SQL;
  let sql: SQL;
  let ledger: PostgresDeliveryLedger;

  beforeAll(async () => {
    admin = new SQL({ url: url ?? '', max: 1 });
    // What a run that was cut off left on the server: its `afterAll` never came.
    await sweepProbeDatabases(executorOf(admin), PROBE_DB);
    await admin.unsafe(`create database ${PROBE_DB}`);
    const probe = new URL(url ?? '');
    probe.pathname = `/${PROBE_DB}`;
    sql = new SQL({ url: probe.toString(), max: 1 });
    await sql.unsafe(SQL_NOTIFY_DELIVERIES_TABLE);
    const executor = executorOf(sql);
    ledger = postgresDeliveryLedger({ executor });
  });

  beforeEach(async () => {
    resetJobs();
    await sql.unsafe('truncate x_notify_deliveries');
    installNotifyStores({ ledger });
  });

  afterAll(async () => {
    await sql?.close();
    await admin?.unsafe(`drop database if exists ${PROBE_DB} with (force)`);
    await admin?.close();
  });

  test('its key is the same on the retry after the other org’s delivery was swept', async () => {
    const keys: string[] = [];
    const handle = notifier<Week>({
      name: 'weekly',
      input: t.object({ orgId: t.string, week: t.string }),
      tenant: ({ orgId }) => orgId,
      key: ({ week }) => `week:${week}`,
      deliver: [
        {
          channel: smsChannel<Week>({
            message: () => ({ key: 'sms.week' }),
            translate: () => String,
            transport: {
              name: 'dedupes',
              // It takes the second org's message, and its first answer never arrives.
              send: ({ to, idempotencyKey }) => {
                keys.push(idempotencyKey);
                if (keys.length === 2) return Promise.reject(new Error('the connection closed'));
                return Promise.resolve({ transport: 'dedupes', id: 'x', to, idempotencyKey });
              },
            },
          }),
        },
      ],
    } as Parameters<typeof notifier<Week>>[0]);
    const recipients = [{ id: 'ana', to: '+4915112345678' }];
    const payloadOf = (orgId: string) => ({ params: { orgId, week: '52' }, recipients });
    const actorOf = (orgId: string) => userActor({ id: 'worker', orgId });

    await driver<Week>({ runId: 'a', actor: actorOf('org-a') }).finish(handle, payloadOf('org-a'));

    const store = memoryStepStore();
    await store.put({
      ...{ status: 'completed', startedAt: 1, completedAt: 1, attempts: 1 },
      ...{ runId: 'b', name: 'open', output: { at: START, recipients } },
    });
    const parked = driver<Week>({ runId: 'b', store, actor: actorOf('org-b') });
    parked.clock.set(START + HOUR_MS);
    await expect(parked.once(handle, payloadOf('org-b'))).rejects.toThrow('X_NOTIFY');
    expect(await ledger.purgeExpired(START + 24 * HOUR_MS + 1)).toBe(1);
    parked.clock.set(START + 24 * HOUR_MS + 2);
    expect(await parked.finish(handle, payloadOf('org-b'))).toMatchObject({ delivered: 1 });

    expect(keys).toEqual(
      ['org-a', 'org-b', 'org-b'].map((org) =>
        smsIdempotencyKey('weekly', 'week:52', 'sms', 'ana', org),
      ),
    );
  });
});
