// The Postgres ledger over a recording executor: the claim's atomicity is Postgres's problem, but
// how this store READS the answer is this package's, and getting it backwards means every replay
// sends again.

import { describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import type { DeliveryClaim } from './ledger';
import {
  DEFAULT_DELIVERY_WINDOW_MS,
  postgresDeliveryLedger,
  SQL_NOTIFY_CLAIM,
  SQL_NOTIFY_DELIVERIES_PURGE,
  SQL_NOTIFY_DELIVERIES_TABLE,
  SQL_NOTIFY_SETTLE,
} from './ledger-pg';
import { PURGE_BATCH, PURGE_MAX_BATCHES } from './purge-batches';

const AT = new Date('2026-08-24T09:00:00Z');
const claim: DeliveryClaim = {
  notifier: 'post.liked',
  key: 'like:p1',
  recipient: 'ana',
  channel: 'email',
};

interface Call {
  readonly sql: string;
  readonly params: readonly unknown[];
}

const executorOf = (answers: readonly (readonly unknown[])[], calls: Call[]): PgExecutor => ({
  query: <R>(sql: string, params: readonly unknown[]): Promise<readonly R[]> => {
    calls.push({ sql, params });
    return Promise.resolve((answers[calls.length - 1] ?? []) as readonly R[]);
  },
});

describe('unit · postgres delivery ledger', () => {
  test('a returned row means this caller owns the delivery; no row means it already went out', async () => {
    const calls: Call[] = [];
    const owned = postgresDeliveryLedger({
      executor: executorOf([[{ attempts: 1 }]], calls),
      reclaimAfterMs: 60_000,
    });
    const answer = await owned.claim(claim, AT);
    if (answer.outcome !== 'owned') expect.unreachable('a returned row is ownership');
    expect(calls[0]?.sql).toBe(SQL_NOTIFY_CLAIM);
    expect(calls[0]?.params).toEqual([
      'post.liked',
      'like:p1',
      'ana',
      'email',
      AT,
      answer.claimId,
      new Date(AT.getTime() - 60_000),
      null,
      null,
    ]);
    expect(calls).toHaveLength(1);

    const row = { ...claim, attempts: 1, at: AT.toISOString() };
    const taken = postgresDeliveryLedger({
      executor: executorOf([[], [{ ...row, status: 'sent' }]], []),
    });
    expect(await taken.claim(claim, AT)).toEqual({ outcome: 'sent' });
  });

  test('no row and an unsent one is another attempt, told how long is left and never `sent`', async () => {
    const row = { ...claim, attempts: 1, at: AT.toISOString(), status: 'sending' };
    const held = postgresDeliveryLedger({
      executor: executorOf([[], [row]], []),
      reclaimAfterMs: 60_000,
    });
    expect(await held.claim(claim, new Date(AT.getTime() + 15_000))).toEqual({
      outcome: 'held',
      retryAfterMs: 45_000,
    });
    // A row a sweep took between the two statements: retry; the next claim finds it free.
    const swept = postgresDeliveryLedger({ executor: executorOf([[], []], []), reclaimAfterMs: 1 });
    expect((await swept.claim(claim, AT)).outcome).toBe('held');
  });

  test('the claim statement refuses to re-claim a `sent` row, in the statement itself', () => {
    // The `where` on the `do update` is the whole guarantee: without it the upsert would bump
    // `attempts` on a completed delivery and hand the caller a row back.
    expect(SQL_NOTIFY_CLAIM).toContain("where x_notify_deliveries.status <> 'sent'");
    expect(SQL_NOTIFY_CLAIM).toContain(
      "and (x_notify_deliveries.status <> 'sending' or x_notify_deliveries.at < $7)",
    );
    expect(SQL_NOTIFY_CLAIM).toContain(
      "on conflict (notifier, key, channel, coalesce(recipient, ''))",
    );
  });

  test("the unique index reads a null recipient as '' so a bulk claim has exactly one row", () => {
    // NULLs are distinct in a plain unique index on every Postgres before 15, which would let one
    // bulk send be claimed an unbounded number of times.
    expect(SQL_NOTIFY_DELIVERIES_TABLE).toContain(
      "on x_notify_deliveries (notifier, key, channel, coalesce(recipient, ''))",
    );
    expect(SQL_NOTIFY_DELIVERIES_TABLE).toContain('create table if not exists x_notify_deliveries');
  });

  test('settle names the status and the clock, positionally, on every path', async () => {
    const calls: Call[] = [];
    const ledger = postgresDeliveryLedger({ executor: executorOf([[{ key: 'k' }], []], calls) });
    expect(await ledger.settle(claim, 'sent', AT, 'id-1')).toBe(true);
    expect(calls[0]?.sql).toBe(SQL_NOTIFY_SETTLE);
    expect(calls[0]?.params).toEqual([
      'post.liked',
      'like:p1',
      'ana',
      'email',
      'sent',
      AT,
      'id-1',
      null,
    ]);
    // Scoped by all four columns, so settling one channel never touches another's row.
    expect(SQL_NOTIFY_SETTLE).toContain("coalesce(recipient, '') = coalesce($3, '')");
    expect(SQL_NOTIFY_SETTLE).toContain("claim_id = $7::uuid and status = 'sending'");
    // No row back is the fence holding, and the caller is told.
    expect(await ledger.settle(claim, 'sent', AT, 'id-2')).toBe(false);
  });

  test('the column is added by `alter`, never by editing the create', () => {
    expect(SQL_NOTIFY_DELIVERIES_TABLE).toContain(
      'alter table x_notify_deliveries add column if not exists claim_id uuid',
    );
    expect(SQL_NOTIFY_DELIVERIES_TABLE.split('alter table')[0]).not.toMatch(/\bclaim_id\b/);
  });

  test('a delivery nothing has ever claimed answers undefined rather than a row', async () => {
    const ledger = postgresDeliveryLedger({ executor: executorOf([[]], []) });
    expect(await ledger.find(claim)).toBeUndefined();
  });

  test('a status column this build does not know reads as `failed`, never as `sent`', async () => {
    const ledger = postgresDeliveryLedger({
      executor: executorOf(
        [[{ ...claim, status: 'queued-for-later', attempts: 3, at: AT.toISOString() }]],
        [],
      ),
    });
    const record = await ledger.find(claim);
    // Only `sent` suppresses a resend, so nothing unknown may be allowed to imply it.
    expect(record?.status).toBe('failed');
    expect(record?.at).toEqual(AT);
  });
});

describe('unit · delivery retention', () => {
  // The cutoff is `nowMs - windowMs`, computed from the JOB's clock. A cutoff computed inside
  // Postgres (`now() - interval`) measures the offset between two clocks instead of the age of the
  // row, because `at` is written by whichever process took the delivery.
  test('the cutoff is the caller clock minus the ledger own window', async () => {
    const calls: Call[] = [];
    const ledger = postgresDeliveryLedger({
      executor: executorOf([[]], calls),
      windowMs: 60_000,
    });
    await ledger.purgeExpired(AT.getTime());
    expect(SQL_NOTIFY_DELIVERIES_PURGE).toContain('at < $1');
    expect(calls[0]?.params).toEqual([new Date(AT.getTime() - 60_000), PURGE_BATCH]);
  });

  test('the window defaults to 24h and is readable, so a caller can copy it', () => {
    const ledger = postgresDeliveryLedger({ executor: executorOf([[]], []) });
    expect(DEFAULT_DELIVERY_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
    expect(ledger.windowMs).toBe(DEFAULT_DELIVERY_WINDOW_MS);
  });

  // Without `returning`, `rows.length` is zero on every sweep while the delete succeeds.
  test('the count is read off returned rows, not off an unreturning delete', async () => {
    const calls: Call[] = [];
    const ledger = postgresDeliveryLedger({ executor: executorOf([[{ key: 'a' }]], calls) });
    expect(await ledger.purgeExpired(AT.getTime())).toBe(1);
    expect(calls[0]?.sql).toContain('returning');
  });

  test('a backlog is deleted batch by batch, and what a pass leaves is the next one’s', async () => {
    const full = Array.from({ length: PURGE_BATCH }, () => ({ gone: 1 }));
    const calls: Call[] = [];
    const some = postgresDeliveryLedger({
      executor: executorOf([full, full, [{ gone: 1 }]], calls),
    });
    expect(await some.purgeExpired(AT.getTime())).toBe(PURGE_BATCH * 2 + 1);
    expect(calls).toHaveLength(3);
    const endless = Array.from({ length: PURGE_MAX_BATCHES + 1 }, () => full);
    const more = postgresDeliveryLedger({ executor: executorOf(endless, []) });
    expect(await more.purgeExpired(AT.getTime())).toBe(PURGE_BATCH * PURGE_MAX_BATCHES);
  });

  test('a window that is not a positive finite number is refused at construction', () => {
    for (const windowMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(() => postgresDeliveryLedger({ executor: executorOf([[]], []), windowMs })).toThrow();
    }
  });
});
