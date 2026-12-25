// The sweep of `x_verifications` beside the requests that write the same rows, on two connections:
// it waits for nobody, and a link mailed while it runs opens. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { type DbClient, type PostgresClient, raw } from '@ultimat3/db';
import { postgresAuthAdapter } from './builtin-adapter';
import {
  LIVE_SETUP_MS,
  LIVE_URL,
  type LiveDatabase,
  liveDatabase,
  openTransaction,
  untilBlocked,
} from './live-database-fixture';
import { sha256Hex } from './tokens';
import { verificationsPurgeTarget } from './verification-purge';

const DAY = 86_400_000;
const executorOf = (client: DbClient): PgExecutor => ({
  query: (text, values) => client.query({ text, values: [...values] }),
});
const sweep = (client: DbClient): Promise<number> =>
  verificationsPurgeTarget({ executor: executorOf(client) }).purgeExpired(Date.now());
const link = (token: string, expiresAt: number) => ({
  id: crypto.randomUUID(),
  purpose: 'sign-in',
  identifier: 'ada@x.test',
  tokenHash: sha256Hex(token),
  expiresAt: new Date(expiresAt),
  consumedAt: null,
  createdAt: new Date(expiresAt - DAY),
});

describe.skipIf(LIVE_URL === '')('live · the sweep beside requests for the same address', () => {
  let database: LiveDatabase;
  let requests: PostgresClient;
  let sweeper: PostgresClient;

  beforeAll(async () => {
    database = await liveDatabase('verify_purge');
    requests = database.connect('purge-requests', { max: 2 });
    sweeper = database.connect('purge-sweeper', { max: 2 });
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await database?.drop();
  });
  const opens = async (token: string): Promise<boolean> =>
    (await postgresAuthAdapter(requests).takeVerification(
      'sign-in',
      'ada@x.test',
      sha256Hex(token),
    )) !== null;

  test('a request that is writing a new link over an old row keeps it, and holds nobody up', async () => {
    await postgresAuthAdapter(requests).putVerification(link('old', Date.now() - 9 * DAY));
    const issuing = await openTransaction(requests, (tx) =>
      postgresAuthAdapter(tx).putVerification(link('new', Date.now() + DAY)),
    );
    // Answered while the request is still open: the row is passed over, not waited for.
    expect(await sweep(sweeper)).toBe(0);
    await issuing.end();
    expect(await sweep(sweeper)).toBe(0);
    expect(await opens('new')).toBe(true);
  });

  test('a request that arrives while the old row is being deleted writes its own', async () => {
    await sweeper.execute(raw('truncate x_verifications'));
    await postgresAuthAdapter(requests).putVerification(link('old', Date.now() - 9 * DAY));
    let removed = 0;
    const sweeping = await openTransaction(sweeper, async (tx) => {
      removed = await sweep(tx);
    });
    expect(removed).toBe(1);
    const issued = postgresAuthAdapter(requests).putVerification(link('new', Date.now() + DAY));
    expect(await untilBlocked(sweeper, 'purge-requests')).toBe(true);
    await sweeping.end();
    await issued;
    expect(await opens('old')).toBe(false);
    expect(await opens('new')).toBe(true);
  });
});
