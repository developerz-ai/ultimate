// `postgresWebhookLedger()` against a real Postgres: the consecutive count a disable is decided on, under
// concurrent attempts too, a verdict every replica reads and the first reason kept, the app's
// `enable`, and `prune` deleting only what is older than the app's window. Skips unless
// `TEST_DATABASE_URL`.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import { SQL_JOBS_TABLE } from './driver-pg-ddl';
import { postgresWebhookLedger, WEBHOOK_PRUNE_BATCH } from './driver-pg-webhook-ledger';
import type { WebhookAttempt } from './webhook-ledger';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_webhook_ledger_live');

const probeUrl = (): string => {
  const parsed = new URL(url ?? 'postgres://localhost/postgres');
  parsed.pathname = `/${PROBE_DB}`;
  return parsed.toString();
};

const attempt = (endpointId: string, ok: boolean, n = 1): WebhookAttempt => ({
  webhook: 'orders.paid',
  endpointId,
  eventId: `evt_${n}`,
  topic: 'orders.paid',
  attempt: n,
  ok,
  status: ok ? 200 : 503,
  at: 1_766_000_000_000 + n,
  durationMs: 12.5,
  ...(ok ? {} : { error: 'HTTP 503' }),
});

describe.skipIf(!hasPostgres)('live · postgres · postgresWebhookLedger()', () => {
  let admin: PostgresClient;
  let client: PostgresClient;
  const ledger = () => postgresWebhookLedger({ executor: dbExecutor(() => client) });

  beforeAll(async () => {
    admin = postgresClient({ url: url ?? '', role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    client = postgresClient({ url: probeUrl(), role: 'web', profile: { max: 8 } });
    // The jobs install itself — the one the boot applies — so the test proves the ledger's tables
    // ship with it, not with this file.
    for (const statement of SQL_JOBS_TABLE.split(';')) {
      if (statement.trim() !== '') await client.execute(raw(statement));
    }
  });

  beforeEach(async () => {
    await client.execute(raw('truncate x_webhook_attempts, x_webhook_endpoints'));
  });

  afterAll(async () => {
    await client?.close();
    await admin?.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin?.close();
  });

  test('counts CONSECUTIVE failures per endpoint; a success resets it; every attempt is a row', async () => {
    const book = ledger();
    expect(await book.record(attempt('ep_a', false, 1))).toBe(1);
    expect(await book.record(attempt('ep_a', false, 2))).toBe(2);
    expect(await book.record(attempt('ep_b', false, 1))).toBe(1);
    expect(await book.record(attempt('ep_a', true, 3))).toBe(0);
    expect(await book.record(attempt('ep_a', false, 4))).toBe(1);
    const rows = await client.query<{ n: string }>({
      text: 'select count(*)::text as n from x_webhook_attempts',
      values: [],
    });
    expect(rows[0]?.n).toBe('5');
  });

  test('concurrent failures of one endpoint each count: twenty attempts, a count of twenty', async () => {
    const counts = await Promise.all(
      Array.from({ length: 20 }, (_, n) => ledger().record(attempt('ep_hot', false, n + 1))),
    );
    expect([...counts].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, n) => n + 1));
  });

  test('a disable is read by every replica, keeps the first reason, and the app re-enables', async () => {
    const one = ledger();
    const other = ledger();
    expect(await other.isDisabled('ep_a')).toBe(false);
    await one.record(attempt('ep_a', false));
    await one.disable('ep_a', 'first verdict');
    await other.disable('ep_a', 'late in-flight verdict');
    expect(await other.isDisabled('ep_a')).toBe(true);
    const rows = await client.query<{ reason: string }>({
      text: 'select disabled_reason as reason from x_webhook_endpoints where endpoint_id = $1',
      values: ['ep_a'],
    });
    expect(rows[0]?.reason).toBe('first verdict');
    await one.enable('ep_a', { tenant: undefined });
    expect(await other.isDisabled('ep_a')).toBe(false);
    expect(await other.record(attempt('ep_a', false))).toBe(1);
  });

  test("an in-flight attempt's disable never undoes the app's re-enable in between", async () => {
    const book = ledger();
    for (let n = 1; n <= 3; n += 1) await book.record(attempt('ep_a', false, n));
    // The attempt read 3 and is about to disable; the operator re-enables first.
    await book.enable('ep_a', { tenant: undefined });
    await book.disable('ep_a', 'stale verdict', { atLeast: 3 });
    expect(await book.isDisabled('ep_a')).toBe(false);
    // Never recorded: no count, nothing to disable on.
    await book.disable('ep_new', 'no count', { atLeast: 1 });
    expect(await book.isDisabled('ep_new')).toBe(false);
    for (let n = 4; n <= 6; n += 1) await book.record(attempt('ep_a', false, n));
    await book.disable('ep_a', 'fresh verdict', { atLeast: 3 });
    expect(await book.isDisabled('ep_a')).toBe(true);
  });

  test('two tenants with the same endpoint id keep separate counts, verdicts and enables', async () => {
    const book = ledger();
    const of = (tenant: string | undefined, n: number): WebhookAttempt => ({
      ...attempt('ep_a', false, n),
      ...(tenant === undefined ? {} : { tenant }),
    });
    expect(await book.record(of('org-a', 1))).toBe(1);
    expect(await book.record(of('org-a', 2))).toBe(2);
    expect(await book.record(of('org-b', 1))).toBe(1);
    expect(await book.record(of(undefined, 1))).toBe(1);
    await book.disable('ep_a', 'org-a is down', { atLeast: 2, tenant: 'org-a' });
    await book.disable('ep_a', 'org-b is fine', { atLeast: 2, tenant: 'org-b' });
    expect(await book.isDisabled('ep_a', { tenant: 'org-a' })).toBe(true);
    expect(await book.isDisabled('ep_a', { tenant: 'org-b' })).toBe(false);
    expect(await book.isDisabled('ep_a')).toBe(false);
    await book.enable('ep_a', { tenant: 'org-b' });
    expect(await book.isDisabled('ep_a', { tenant: 'org-a' })).toBe(true);
    await book.enable('ep_a', { tenant: 'org-a' });
    expect(await book.isDisabled('ep_a', { tenant: 'org-a' })).toBe(false);
    const rows = await client.query<{ tenant: string; n: number | string }>({
      text: 'select tenant, count(*) as n from x_webhook_attempts group by tenant order by tenant',
      values: [],
    });
    expect(rows.map((row) => [row.tenant, Number(row.n)])).toEqual([
      ['', 1],
      ['org-a', 2],
      ['org-b', 1],
    ]);
  });

  test('prune deletes only attempts older than the window, and answers how many', async () => {
    const book = ledger();
    for (let n = 1; n <= 3; n += 1) await book.record(attempt('ep_a', false, n));
    await client.execute(
      raw(
        "update x_webhook_attempts set recorded_at = now() - interval '40 days' where attempt <= 2",
      ),
    );
    expect(await book.prune(30 * 86_400_000)).toBe(2);
    expect(await book.prune(30 * 86_400_000)).toBe(0);
    // The count lives on the endpoint row, so pruning the history never lowers it.
    expect(await book.record(attempt('ep_a', false, 4))).toBe(4);
    expect(() => book.prune(Number.NaN)).toThrow();
  });

  // More than one batch: a prune that stopped after its first would leave the oldest behind.
  const seedExpired = (count: number) =>
    client.execute(
      raw(
        `insert into x_webhook_attempts (webhook, endpoint_id, event_id, topic, attempt, ok, at_ms, duration_ms, recorded_at)
         select 'orders.paid', 'ep_old', 'evt_' || n, 'orders.paid', 1, true, n, 1, now() - interval '40 days'
           from generate_series(1, ${count}) as n`,
      ),
    );
  const remaining = async () =>
    (
      await client.query<{ endpoint_id: string; n: number | string }>({
        text: 'select endpoint_id, count(*) as n from x_webhook_attempts group by endpoint_id order by endpoint_id',
        values: [],
      })
    ).map((row) => [row.endpoint_id, Number(row.n)]);

  test('one prune removes every expired attempt past one batch, and nothing fresh', async () => {
    const book = ledger();
    await seedExpired(WEBHOOK_PRUNE_BATCH + 1);
    await book.record(attempt('ep_new', true));
    expect(await book.prune(30 * 86_400_000)).toBe(WEBHOOK_PRUNE_BATCH + 1);
    expect(await remaining()).toEqual([['ep_new', 1]]);
  });

  test('two pruners racing over a full batch leave no expired attempt behind', async () => {
    const book = ledger();
    await seedExpired(WEBHOOK_PRUNE_BATCH * 2 + 1);
    await book.record(attempt('ep_new', true));
    const [a, b] = await Promise.all([book.prune(30 * 86_400_000), book.prune(30 * 86_400_000)]);
    expect((a ?? 0) + (b ?? 0)).toBe(WEBHOOK_PRUNE_BATCH * 2 + 1);
    expect(await remaining()).toEqual([['ep_new', 1]]);
  });
});
