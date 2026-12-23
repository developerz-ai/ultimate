// A published `x_outbox` row keeps no copy of its job's input, on a real Postgres (the embedded one).
// The row outlives its job — a week, whatever `jobs.doneRetentionMs` says — so the copy was a
// recipient address and a mail body nothing deleted with the job that carried them. Opt-in (`.job.`).

import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { uuidV7 } from '@ultimat3/core';
import type { Tx } from '@ultimat3/entity';
import { postgresJobDriver } from './driver-pg';
import { embeddedPg } from './embedded-pg-fixture';
import type { OutboxRecord } from './outbox';
import { postgresOutboxStore } from './outbox-pg';
import { publishClaimed } from './outbox-relay-publish';

/** The embedded Postgres boot rides the first test — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

const INPUT = { to: 'someone@example.test', body: 'hello' };

afterAll(async () => {
  await (await embeddedPg()).close();
});

beforeEach(async () => {
  await (await embeddedPg()).reset();
});

const record = (key: string, extra: Partial<OutboxRecord> = {}): OutboxRecord => ({
  id: uuidV7(),
  runId: uuidV7(),
  job: 'mail.send',
  queue: 'default',
  input: INPUT,
  idempotencyKey: key,
  maxAttempts: 3,
  runAt: 1,
  stagedAt: 1,
  ...extra,
});

/** `key → [published, input]` for every outbox row. */
async function outboxRows(): Promise<ReadonlyMap<string, readonly [boolean, unknown]>> {
  const { executor } = await embeddedPg();
  const rows = await executor.query<{ key: string; published: boolean; input: unknown }>(
    `select idempotency_key as key, published_at is not null as published, input from x_outbox`,
    [],
  );
  return new Map(rows.map((row) => [row.key, [row.published, row.input]]));
}

describe('pg · a published outbox row', () => {
  test('keeps no copy of the input: the job holds it, published in a batch or alone', async () => {
    const { executor } = await embeddedPg();
    const store = postgresOutboxStore({ executor, txExecutor: () => executor });
    const driver = postgresJobDriver({ executor });
    const tx = {} as Tx;
    // Two plain rows go out as one batch; the debounced one goes alone (`markPublished`).
    for (const row of [
      record('plain-1'),
      record('plain-2'),
      record('debounced', { onConflict: 'replace' }),
    ]) {
      await store.stage(tx, row);
    }
    expect(await publishClaimed({ driver, store }, await store.claim(10))).toBe(3);

    expect(await outboxRows()).toEqual(
      new Map([
        ['plain-1', [true, null]],
        ['plain-2', [true, null]],
        ['debounced', [true, null]],
      ]),
    );
    const jobs = await driver.claim({
      queues: ['default'],
      limit: 10,
      visibilityTimeoutMs: 30_000,
      workerId: 'w',
    });
    expect(jobs.map((row) => row.input)).toEqual([INPUT, INPUT, INPUT]);
  });

  test('a mark that does not land leaves the input to the relay that holds the row now', async () => {
    const { executor } = await embeddedPg();
    const store = postgresOutboxStore({ executor, txExecutor: () => executor });
    await store.stage({} as Tx, record('held'));
    const [held] = await store.claim(10);
    if (held === undefined) return expect.unreachable('the staged row was claimable');
    await store.markPublished(held.id, 1, 'relay-lapsed');
    await store.markPublishedMany?.([held.id], 1, 'relay-lapsed');
    expect(await outboxRows()).toEqual(new Map([['held', [false, INPUT]]]));
  });
});
