// The two fixes that tell an author to open a transaction, run as printed: over a real Postgres,
// through the boot's own wiring (`postgresOutboxStore`, `currentTx`), with only the names the line
// asks for in scope. Both said `ctx.tx(…)`, which no `Ctx` has ever had.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { isUltimateError, type UltimateError } from '@ultimat3/core';
import { paced } from '@ultimat3/core/test-pace';
import {
  currentTx,
  dbExecutor,
  type PgliteClient,
  pgliteClient,
  setDbClient,
  withTransaction,
} from '@ultimat3/db';
import { t } from '@ultimat3/schema';
import { memoryJobDriver } from './driver-memory';
import { SQL_JOBS_TABLE } from './driver-pg-ddl';
import { OutboxNoTxError } from './errors';
import { type JobHandle, job, resetJobs } from './job';
import { outboxJobsFacade, resetJobsFacade, setJobsFacade } from './outbox';
import { postgresOutboxStore } from './outbox-pg';
import { WebhookEventUnknownError } from './webhook-errors';

const BOOT_MS = paced(120_000);

interface Input {
  readonly eventId: string;
}

let client: PgliteClient;
let handle: JobHandle<Input>;

beforeAll(async () => {
  client = pgliteClient();
  for (const statement of SQL_JOBS_TABLE.split(';')) {
    if (statement.trim() !== '') await client.query({ text: statement, values: [] });
  }
  await client.query({ text: 'create table app_events (id text primary key)', values: [] });
  setDbClient(client);
  const store = postgresOutboxStore({
    executor: dbExecutor(() => client),
    // As the boot binds it (`runtime-queue.ts`): the open transaction's own connection.
    txExecutor: () => dbExecutor(() => currentTx() ?? client),
  });
  setJobsFacade(
    outboxJobsFacade({ store, driver: memoryJobDriver(), mode: 'required' }, currentTx),
  );
  handle = job({
    name: 'deliver-event',
    tenant: 'none',
    input: t.object({ eventId: t.string }),
    idempotencyKey: (input) => input.eventId,
    retry: { attempts: 1, jitter: 'none' },
    run: async () => undefined,
  });
}, BOOT_MS);

afterAll(async () => {
  resetJobsFacade();
  resetJobs();
  setDbClient(undefined);
  await client.close();
});

beforeEach(async () => {
  await client.query({ text: 'delete from x_outbox', values: [] });
  await client.query({ text: 'delete from app_events', values: [] });
});

const count = async (table: 'x_outbox' | 'app_events'): Promise<number> => {
  const [row] = await client.query<{ n: number }>({
    text: `select count(*)::int as n from ${table}`,
    values: [],
  });
  return row?.n ?? -1;
};

const insertEvent = (id: string): Promise<unknown> =>
  // The open transaction's own connection, as a repository's write is.
  dbExecutor().query('insert into app_events (id) values ($1)', [id]);

/** The printed line, its trailing note included, awaited with exactly the names it uses. */
const paste = async (fix: string, body?: string): Promise<unknown> => {
  const line = body === undefined ? fix : fix.replace(/\/\* .*? \*\//, () => body);
  const run = new Function(
    'withTransaction',
    'handle',
    'input',
    'insertEvent',
    `return ${line}`,
  ) as (...scope: unknown[]) => Promise<unknown>;
  return run(withTransaction, handle, { eventId: 'e1' }, insertEvent);
};

describe('a fix that opens a transaction, run as printed', () => {
  test('X_OUTBOX_NO_TX: the enqueue it refused is staged', async () => {
    let refused: UltimateError | undefined;
    try {
      await handle.enqueue({ eventId: 'e1' });
    } catch (error) {
      if (isUltimateError(error)) refused = error;
    }
    expect(refused).toBeInstanceOf(OutboxNoTxError);
    expect(await count('x_outbox')).toBe(0);
    await paste(refused?.fix ?? '');
    expect(await count('x_outbox')).toBe(1);
  });

  test('X_WEBHOOK_EVENT_UNKNOWN: the event and its delivery commit together, or neither does', async () => {
    const { fix } = new WebhookEventUnknownError({ webhook: 'orders', eventId: 'e1' });
    await paste(fix);
    const both = 'await insertEvent(input.eventId); await handle.enqueue(input);';
    await expect(paste(fix, `${both} throw input;`)).rejects.toEqual({ eventId: 'e1' });
    expect([await count('app_events'), await count('x_outbox')]).toEqual([0, 0]);
    await paste(fix, both);
    expect([await count('app_events'), await count('x_outbox')]).toEqual([1, 1]);
  });
});
