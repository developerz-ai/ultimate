// A push subscription belongs to the unit of work that saved it. The boot's default store took the
// pool beside the outbox that takes `currentTx()`, so a subscribe inside a transaction that rolled
// back still left its row — and a row the app wrote beside it was gone.
//
// A real server, and only a real server: on the embedded single-session database a pooled statement
// runs inside the open transaction anyway, so this could not fail there. Skips unless
// `TEST_DATABASE_URL` is set — never `DATABASE_URL`, because this file creates and drops a database.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs'; // why: Bun has no mkdtemp and no recursive remove.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { assert, defineConfig, probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import { postgresClient, withTransaction } from '@ultimat3/db';
import type { PushSubscriptionRecord, PushSubscriptionStore } from '@ultimat3/pwa';
import { resetWebPush, webPushRuntime } from '@ultimat3/pwa';
import { resolveServices } from './runtime-bindings';
import { installAppWebPush, selectWebPush } from './runtime-push';
import type { RunningQueue } from './runtime-queue';
import { startQueue } from './runtime-queue';

const url = Bun.env['TEST_DATABASE_URL'];
const describeLive = url === undefined ? describe.skip : describe;

const BOOT_TIMEOUT_MS = 60_000;
/** Its own database, because the boot applies DDL to it. Never the one `TEST_DATABASE_URL` names. */
const PROBE_DB = probeDatabaseName('x_push_tx_probe');

const probeUrl = (): string => {
  const parsed = new URL(url ?? '');
  parsed.pathname = `/${PROBE_DB}`;
  return parsed.href;
};

const admin = async (statement: string, values: readonly unknown[] = []): Promise<unknown[]> => {
  const sql = new Bun.SQL(url ?? '', { max: 1 });
  try {
    return [...(await sql.unsafe(statement, [...values]))];
  } finally {
    await sql.end();
  }
};

const adminExecutor = {
  query: async <R>(text: string, values: readonly unknown[]): Promise<readonly R[]> =>
    (await admin(text, values)) as R[],
};

const withPush = defineConfig({
  name: 'fixture',
  pwa: {
    enabled: true,
    name: 'Fixture',
    offline: { fallback: '/offline' },
    colors: {
      light: { themeColor: '#1b1f3b', backgroundColor: '#ffffff' },
      dark: { themeColor: '#1b1f3b', backgroundColor: '#0b0d1a' },
    },
    push: true,
    vapid: { subject: 'mailto:ops@example.test' },
  },
});

const record = (path: string): PushSubscriptionRecord => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${path}`,
  keys: { p256dh: 'p', auth: 'a' },
  locale: 'en',
  timeZone: 'Europe/Berlin',
  actorId: 'ana',
  createdAt: 0,
  expirationTime: null,
});

afterEach(() => resetWebPush());

/** What the business rule throws to refuse: input to the rollback, never the test's verdict. */
class Refused extends TypeError {}

describeLive('live · postgres · a push subscription lives and dies with its transaction', () => {
  let root: string;
  let queue: RunningQueue | undefined;
  let release: (() => void) | undefined;

  const store = (): PushSubscriptionStore => webPushRuntime('test').store;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'x-push-tx-'));
    await admin(`drop database if exists ${PROBE_DB} with (force)`);
    await sweepProbeDatabases(adminExecutor, PROBE_DB);
    await admin(`create database ${PROBE_DB}`);
  }, BOOT_TIMEOUT_MS);

  beforeEach(async () => {
    queue = await startQueue(
      resolveServices(root, { DATABASE_URL: probeUrl() }),
      undefined,
      {},
      'apply',
    );
    await queue.db.query({ text: 'truncate x_push_subscriptions', values: [] });
    const selection = await selectWebPush(withPush, { ULTIMATE_ENV: 'development' });
    assert(selection !== undefined, 'push is on', 'pwa.vapid is set in the fixture config');
    // The boot's call, with no `runtime.ts` store: the default the fix is about.
    release = await installAppWebPush(selection, queue.db);
  }, BOOT_TIMEOUT_MS);

  afterEach(async () => {
    release?.();
    await queue?.stop();
    queue = undefined;
  }, BOOT_TIMEOUT_MS);

  afterAll(async () => {
    rmSync(root, { recursive: true, force: true });
    await admin(`drop database if exists ${PROBE_DB} with (force)`);
  }, BOOT_TIMEOUT_MS);

  test('a subscribe inside a transaction that rolls back leaves no subscription', async () => {
    const refused = new Refused('the business rule refused');
    await expect(
      withTransaction(async () => {
        await store().save(record('rolled-back'));
        throw refused;
      }),
    ).rejects.toBe(refused);
    expect(await store().listFor('ana')).toEqual([]);
  });

  test('a subscribe inside a committed transaction is kept', async () => {
    await withTransaction(async () => {
      await store().save(record('committed'));
    });
    expect(await store().listFor('ana')).toEqual([record('committed')]);
  });

  // A transaction opened on ANOTHER database has no `x_push_subscriptions`: the save stays on this
  // boot's pool rather than failing there, or landing where this store never lists.
  test('inside a transaction on another database, the save lands on the boot database', async () => {
    const shard = postgresClient({ url: url ?? '' });
    try {
      await withTransaction(
        async () => {
          await store().save(record('beside-a-shard'));
        },
        { client: shard },
      );
    } finally {
      await shard.close();
    }
    expect(await store().listFor('ana')).toEqual([record('beside-a-shard')]);
  });

  test('outside a transaction nothing changes: the save lands on the pool', async () => {
    await store().save(record('direct'));
    expect(await store().listFor('ana')).toEqual([record('direct')]);
  });
});
