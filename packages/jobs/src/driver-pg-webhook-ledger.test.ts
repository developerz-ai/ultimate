// `prune` over a recording executor: the cutoff is the database's, read ONCE per call, so attempts
// aging past the window while it runs never keep it going; every batch deletes up to that instant.

import { describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { postgresWebhookLedger, WEBHOOK_PRUNE_BATCH } from './driver-pg-webhook-ledger';
import { SQL_WEBHOOK_PRUNE, SQL_WEBHOOK_PRUNE_CUTOFF } from './driver-pg-webhook-sql';

describe('postgresWebhookLedger().prune', () => {
  test('reads the cutoff once and hands every batch that same instant', async () => {
    const calls: { sql: string; params: readonly unknown[] }[] = [];
    // Two full batches, then a short one: three deletes, one cutoff.
    const batches = [WEBHOOK_PRUNE_BATCH, WEBHOOK_PRUNE_BATCH, 3];
    const executor: PgExecutor = {
      query: <R>(sql: string, params: readonly unknown[]): Promise<readonly R[]> => {
        calls.push({ sql, params });
        if (sql === SQL_WEBHOOK_PRUNE_CUTOFF) {
          return Promise.resolve([{ cutoff: '2026-11-19 00:00:00+00' }] as R[]);
        }
        const size = batches.shift() ?? 0;
        return Promise.resolve(Array.from({ length: size }, (_, id) => ({ id })) as R[]);
      },
    };
    const pruned = await postgresWebhookLedger({ executor }).prune(30 * 86_400_000);
    expect(pruned).toBe(WEBHOOK_PRUNE_BATCH * 2 + 3);
    expect(calls.filter((call) => call.sql === SQL_WEBHOOK_PRUNE_CUTOFF)).toHaveLength(1);
    const deletes = calls.filter((call) => call.sql === SQL_WEBHOOK_PRUNE);
    expect(deletes.map((call) => call.params)).toEqual([
      ['2026-11-19 00:00:00+00', WEBHOOK_PRUNE_BATCH],
      ['2026-11-19 00:00:00+00', WEBHOOK_PRUNE_BATCH],
      ['2026-11-19 00:00:00+00', WEBHOOK_PRUNE_BATCH],
    ]);
  });

  test('locks the batch it selects and skips one another pruner holds', () => {
    expect(SQL_WEBHOOK_PRUNE).toContain('for update skip locked');
  });
});
