// The end of a run, on Postgres 17: a real process killed inside its handler, and a settle that waits
// for the only connection of the pool while its request's deadline passes. Both left a committed
// charge under a key that answered 409 for a day. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import {
  ctxOf,
  probeDatabaseName,
  runWithContext,
  sweepProbeDatabases,
  UltimateError,
} from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import type { IdempotencyStore } from './idempotency';
import { idempotencyCeilingMs, withIdempotency } from './idempotency';
import { KILL_ME } from './idempotency-killed-fixture';
import { leaseFor } from './idempotency-lease';
import { postgresUnderTest, type TxHarness, txHarness } from './idempotency-tx-fixture';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_action_lease_live');
const KEY = '["chargeCard","user","u1",null,"k1"]';

const codeOf = (error: unknown): unknown => (error as { code?: unknown }).code;

describe.skipIf(!hasPostgres)('live · postgres · how a keyed run ends', () => {
  let admin: PostgresClient;
  let client: PostgresClient;
  let harness: TxHarness;
  const probeUrl = new URL(url ?? 'postgres://localhost/postgres');
  probeUrl.pathname = `/${PROBE_DB}`;

  beforeAll(async () => {
    admin = postgresClient({ url: url ?? '', role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    client = postgresClient({ url: probeUrl.toString(), role: 'web', profile: { max: 4 } });
    harness = await txHarness(client, await postgresUnderTest(client));
  });
  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin.close();
  });
  beforeEach(() => harness.reset());

  test('a pod killed after its write: 409 until the lease ends, then "nobody knows", one write', async () => {
    const pod = Bun.spawn({
      cmd: [
        process.execPath,
        join(import.meta.dir, 'idempotency-killed-fixture.ts'),
        probeUrl.toString(),
        KEY,
        'ch_1',
      ],
      stdout: 'pipe',
      stderr: 'inherit',
    });
    let said = '';
    for await (const chunk of pod.stdout) {
      said += new TextDecoder().decode(chunk);
      if (said.includes(KILL_ME)) break;
    }
    pod.kill('SIGKILL');
    await pod.exited;

    const retry = () => harness.chargeAutocommit(KEY, 'ch_2').catch((error: unknown) => error);
    expect(codeOf(await retry())).toBe('X_IDEMPOTENCY_CONFLICT');
    // The pod's lease, not this process's: written with the row, and counted by the database.
    await harness.age(KEY, leaseFor(idempotencyCeilingMs()) + 1_000);
    const told = await Promise.all([retry(), retry(), retry()]);
    expect(told.map(codeOf)).toEqual(Array(3).fill('X_IDEMPOTENCY_REPLAYED_FAILURE'));
    expect(await harness.charges()).toEqual(['ch_1']);
  });

  test('a settle that waits for the only connection past the deadline still lands', async () => {
    const small = postgresClient({ url: probeUrl.toString(), role: 'web', profile: { max: 1 } });
    try {
      const { store } = await postgresUnderTest(small);
      const deadline = new AbortController();
      const timedOut = new UltimateError({
        code: 'X_TIMEOUT',
        cause: 'past the deadline',
        fix: 'x verify --json',
      });
      let holding: Promise<unknown> = Promise.resolve();
      let runs = 0;
      const run = async () => {
        runs += 1;
        // Another request takes the connection as the handler ends.
        holding = small.query(raw('select pg_sleep(0.3)'));
        return 'ch_1';
      };
      const queued: IdempotencyStore = {
        ...store,
        settle: (...args) => {
          const settling = store.settle(...args);
          // In the pool's queue by now, behind that request; and the deadline passes.
          deadline.abort(timedOut);
          return settling;
        },
      };
      const first = await runWithContext(ctxOf({ signal: deadline.signal }), () =>
        withIdempotency(queued, KEY, null, run).catch((error: unknown) => error),
      );
      await holding;
      expect(first).toEqual({ value: 'ch_1', replayed: false });
      expect(await withIdempotency(store, KEY, null, run)).toMatchObject({
        value: 'ch_1',
        replayed: true,
      });
      expect(runs).toBe(1);
    } finally {
      await small.close();
    }
  });
});
