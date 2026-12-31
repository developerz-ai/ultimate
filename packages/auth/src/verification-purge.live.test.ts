// The sweep of `x_verifications` beside the requests that write the same rows, on two connections:
// it waits for nobody, and a link mailed while it runs opens. And its plan, on a table large enough for
// Postgres to choose one. Skips unless `TEST_DATABASE_URL` is set.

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
import { SQL_VERIFICATION_PURGE_BATCH, verificationsPurgeTarget } from './verification-purge';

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

describe.skipIf(LIVE_URL === '')('live · what a sweep with nothing due reads', () => {
  const INDEX = 'x_verifications_expires_at_idx';
  const [MARKS, LINKS] = [120_000, 30_000];
  let database: LiveDatabase;
  let client: PostgresClient;

  beforeAll(async () => {
    database = await liveDatabase('verify_plan');
    client = database.connect('purge-plan', { max: 1 });
    // The marks of joined members, long expired and kept, outnumber the links that still open: they only
    // add up. Dated by the clock the sweep is handed, which under a test is not the server's.
    const at = `timestamptz '${new Date(Date.now()).toISOString()}'`;
    await client.execute(
      raw(`insert into x_verifications (id, purpose, identifier, token_hash, expires_at)
           select 'mark-' || i, 'member-invite:joined', 'm' || i, 'joined:' || i,
                  ${at} - (i % 700 + 2) * interval '1 day'
             from generate_series(1, ${MARKS}) i
           union all
           select 'link-' || i, 'password-reset', 'l' || i, md5(i::text),
                  ${at} + (i % 1200) * interval '1 minute'
             from generate_series(1, ${LINKS}) i`),
    );
    await client.execute(raw('analyze x_verifications'));
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await database?.drop();
  });

  /** What one pass reads: the plan, and the rows it looked at and left. Nothing is due, so it deletes none. */
  const passOver = async (on: DbClient): Promise<{ plan: string; left: number }> => {
    const rows = await on.query<{ readonly 'QUERY PLAN': string }>({
      text: `explain (analyze) ${SQL_VERIFICATION_PURGE_BATCH}`,
      values: [Date.now(), DAY, 1_000],
    });
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
    const left = [...plan.matchAll(/Rows Removed by Filter: (\d+)/g)];
    return { plan, left: left.reduce((sum, [, count]) => sum + Number(count), 0) };
  };

  test('the index of the rows it may delete, and not one row of the table', async () => {
    const { plan, left } = await passOver(client);
    expect(plan).toContain(INDEX);
    expect(plan).not.toContain('Seq Scan on x_verifications');
    expect(left).toBe(0);
    expect(await sweep(client)).toBe(0);
  });

  test('with no index the whole table is read, and with one that holds the marks every mark', async () => {
    const without = await openTransaction(client, async (tx) => {
      await tx.execute(raw(`drop index ${INDEX}`));
      const none = await passOver(tx);
      expect(none.plan).toContain('Seq Scan on x_verifications');
      expect(none.left).toBe(MARKS + LINKS);
      await tx.execute(raw(`create index ${INDEX} on x_verifications (expires_at)`));
      await tx.execute(raw('analyze x_verifications'));
      expect((await passOver(tx)).left).toBeGreaterThanOrEqual(MARKS);
    });
    await without.undo();
    expect((await passOver(client)).left).toBe(0);
  });
});
