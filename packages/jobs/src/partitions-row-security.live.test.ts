// `partitions()` as a worker runs it with `database.rowSecurity` on: logged in as a role that owns
// nothing, on the client the boot installs. It creates the next partition, drops the one `retain`
// expired, and has gained no right to create or drop a table. Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  ctxOf,
  frozenClock,
  probeDatabaseName,
  sweepProbeDatabases,
  userActor,
} from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import {
  assertRowSecurityBinds,
  dbExecutor,
  generateMigration,
  maintainPartitions,
  postgresClient,
  raw,
  rowSecureClient,
  setDbClient,
  setTransactionSettings,
  statementsOf,
  withTransaction,
} from '@ultimat3/db';
import {
  clearRegistry,
  entity,
  rowSecuritySettings,
  text,
  timestamp,
  uuid,
} from '@ultimat3/entity';
import type { ClaimedJob } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import type { AnyJobHandle } from './job';
import { resetJobs } from './job';
import type { PartitionsInput } from './partitions';
import { partitions } from './partitions';
import { resetTasks } from './task';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_partitions_rls');
const OWNER = `${PROBE_DB}_owner`;
const SERVING = `${PROBE_DB}_serving`;

const events = entity('pr_events', {
  columns: { id: uuid(), at: timestamp(), orgId: uuid().tenant(), kind: text() },
  primaryKey: ['id', 'at'],
  partitionBy: { column: 'at', interval: 'month', ahead: 1, retain: { after: '40d' } },
});

const as = (role?: string): PostgresClient => {
  const parsed = new URL(url ?? 'postgres://localhost/postgres');
  parsed.pathname = `/${PROBE_DB}`;
  if (role !== undefined) {
    parsed.username = role;
    parsed.password = role;
  }
  return postgresClient({ url: parsed.toString(), role: 'worker', profile: { max: 2 } });
};

afterAll(() => {
  clearRegistry();
  resetJobs();
  resetTasks();
});

describe.skipIf(!hasPostgres)('live · postgres · partitions() under row security', () => {
  let admin: PostgresClient;
  let migrator: PostgresClient;
  let worker: PostgresClient;
  let now = new Date(0);

  const drop = async (): Promise<void> => {
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin.execute(raw(`drop role if exists ${OWNER}, ${SERVING}`));
  };

  beforeAll(async () => {
    admin = postgresClient({ url: url ?? '', role: 'web', profile: { max: 1 } });
    await drop();
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create role ${OWNER} login bypassrls password '${OWNER}'`));
    await admin.execute(raw(`create role ${SERVING} login password '${SERVING}'`));
    await admin.execute(raw(`create database ${PROBE_DB} owner ${OWNER}`));
    migrator = as(OWNER);
    await migrator.execute(
      raw(
        `alter default privileges in schema public grant select, insert, update, delete on tables to ${SERVING}`,
      ),
    );
    const { up } = generateMigration({
      entities: [events.$describe()],
      name: 'partitioned',
      rowSecurity: { enabled: true, tenants: [{ table: 'pr_events', column: 'org_id' }] },
    });
    // In one transaction `now()` is one instant: the month of the partitions is that of the names.
    now = await withTransaction(
      async (tx) => {
        for (const statement of statementsOf(up)) await tx.execute(raw(statement));
        const row = await tx.one<{ ms: string }>(
          raw('select (extract(epoch from now()) * 1000)::bigint::text as ms'),
        );
        return new Date(Number(row?.ms));
      },
      { client: migrator },
    );
    worker = as(SERVING);
    await assertRowSecurityBinds(worker);
    setTransactionSettings(rowSecuritySettings);
    setDbClient(rowSecureClient(worker));
  });

  afterAll(async () => {
    setTransactionSettings(undefined);
    setDbClient(undefined);
    await worker?.close();
    await migrator?.close();
    await drop();
    await admin.close();
  });

  const month = (offset: number): string => {
    const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
    return `pr_events_p${at.toISOString().slice(0, 10).replaceAll('-', '')}`;
  };

  test('the job creates the next partition and drops the expired; its role can do neither', async () => {
    const maintain = partitions({ name: 'pr.partitions', clock: frozenClock(now) });
    const execute = async (input: PartitionsInput = {}) => {
      const driver = memoryJobDriver();
      await driver.enqueue({
        name: maintain.name,
        queue: maintain.queue,
        input,
        idempotencyKey: maintain.name,
        maxAttempts: 1,
      });
      const [claimed] = await driver.claim({
        queues: [maintain.queue],
        limit: 1,
        visibilityTimeoutMs: 30_000,
        workerId: 'w1',
      });
      return executeJob({
        driver,
        claimed: claimed as ClaimedJob,
        handle: maintain as AnyJobHandle,
        ctx: ctxOf({ role: 'worker', actor: userActor({ id: 'worker-1' }) }),
      });
    };
    const run = async () => {
      const execution = await execute();
      expect(execution.error).toBeUndefined();
      return execution.result;
    };
    const report = (created: readonly string[], dropped: readonly string[]) => ({
      tables: [{ table: 'pr_events', created, dropped }],
    });

    // The day the migration's own partitions run out.
    await migrator.execute(raw(`drop table ${month(1)}`));
    expect(await run()).toEqual(report([month(1)], []));

    // A partition three months back is past its 40 days on any day of the month. The two younger
    // ones are or are not by the date, so they are dropped by hand and the calendar decides nothing.
    const oldest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 4, 9));
    // Asked for them, the job fails and names the owner's call; made by the owner, they are there.
    const refused = await execute({ from: oldest.toISOString() });
    expect(refused.outcome).not.toBe('completed');
    expect(String(refused.error)).toContain("that range is its owner's to make");
    expect(await run()).toEqual(report([], []));
    await maintainPartitions(migrator, events.$describe(), now, { from: oldest });
    await migrator.execute(raw(`drop table ${month(-2)}, ${month(-1)}`));
    expect(await run()).toEqual(report([], [month(-4), month(-3)]));
    expect(await run()).toEqual(report([], []));

    for (const own of [
      'create table mine (id int)',
      `drop table ${month(1)}`,
      'drop table pr_events',
    ]) {
      await expect(worker.execute(raw(own))).rejects.toMatchObject({ meta: { sqlState: '42501' } });
    }
  });
});
