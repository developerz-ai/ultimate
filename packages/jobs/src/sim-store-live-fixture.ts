// Postgres and Redis as a simulated program's store: the real drivers over the real servers, on the
// simulator's clock. Redis takes an injected one. Postgres reads its own `now()` in every statement,
// so the probe database has a `now()` of its own, ahead of the built-in one on the search path: the
// statements that run are the ones that ship, to the letter.

import type { Clock, PgExecutor } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import { nowMs } from './clock';
import type { JobDriver } from './driver';
import { postgresJobDriver } from './driver-pg';
import { SQL_JOBS_TABLE } from './driver-pg-sql';
import { redisJobDriver } from './driver-redis';
import { memoryLeaseStore } from './leases';
import { memoryOutboxStore } from './outbox';
import { postgresOutboxStore } from './outbox-pg';
import type { SimStore } from './sim-store-fixture';
import { memoryTransaction, simTx } from './sim-store-fixture';

export interface LiveSimStore extends SimStore {
  close(): Promise<void>;
}

const PROBE_DB = probeDatabaseName('x_jobs_sim_live');

const SIMULATED_NOW = `
create function sim.now() returns timestamptz language sql stable as $$
  select timestamptz 'epoch' + current_setting('sim.at')::bigint * interval '1 millisecond'
$$`;

/** One database for the suite, on ONE session: a call is a statement, and statements do not race. */
export async function postgresSimStore(url: string): Promise<LiveSimStore> {
  const admin: PostgresClient = postgresClient({ url, role: 'web', profile: { max: 1 } });
  const executor = dbExecutor(() => admin);
  await sweepProbeDatabases(executor, PROBE_DB);
  await admin.execute(raw(`create database ${PROBE_DB}`));
  const probe = new URL(url);
  probe.pathname = `/${PROBE_DB}`;
  const client = postgresClient({ url: probe.toString(), role: 'web', profile: { max: 1 } });
  const run = <R>(text: string, values: readonly unknown[] = []): Promise<readonly R[]> =>
    client.query<R>({ text, values });
  await run('create schema sim');
  await run(SIMULATED_NOW);
  await run('set search_path = sim, pg_catalog');
  await run(`select set_config('sim.at', '0', false)`);
  for (const statement of SQL_JOBS_TABLE.split(';')) {
    if (statement.trim().length > 0) await run(statement);
  }
  const tables = await run<{ name: string }>(
    `select tablename as name from pg_tables where schemaname = 'sim'`,
  );
  const empty = `truncate ${tables.map(({ name }) => name).join(', ')}`;

  return {
    name: 'postgres',
    async open(clock: Clock, between: () => Promise<void>) {
      await run(empty);
      const timed: PgExecutor = {
        async query<R>(text: string, values: readonly unknown[]) {
          await between();
          const at = run(`select set_config('sim.at', $1, false)`, [String(nowMs(clock))]);
          const [, rows] = await Promise.all([at, run<R>(text, values)]);
          return rows;
        },
      };
      const pg = postgresJobDriver({ executor: timed, clock });
      const driver: JobDriver = {
        ...pg,
        // A run taken over comes without its steps, which the worker then lists
        // (`driver-pg-claim-takeover.live.test.ts`): listed here, so the calls compare with memory's.
        claim: async (asked) => {
          const rows = await pg.claim(asked);
          return Promise.all(
            rows.map(async (row) => ({
              ...row,
              steps: row.steps ?? (await pg.steps.list(row.runId)),
            })),
          );
        },
      };
      const relays = new Map<string, ReturnType<typeof postgresOutboxStore>>();
      const outbox = (relayId: string) => {
        const store =
          relays.get(relayId) ??
          postgresOutboxStore({ executor: timed, txExecutor: () => timed, clock, relayId });
        relays.set(relayId, store);
        return store;
      };
      return {
        driver,
        outbox,
        async transaction(work, end) {
          await run('begin');
          await work(simTx());
          await run(end);
        },
        close: async () => driver.close?.(),
      };
    },
    async close() {
      await client.close();
      await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
      await admin.close();
    },
  };
}

/**
 * Redis keeps no lease store and no outbox: it is paired with the memory ones, as an embedder pairs
 * it with its own. What is under test is the queue's scripts.
 */
export function redisSimStore(url: string): LiveSimStore {
  const client = new Bun.RedisClient(url);
  const suite = `xlive-sim-${crypto.randomUUID()}`;
  let opened = 0;
  return {
    name: 'redis',
    open(clock: Clock) {
      opened += 1;
      const driver = redisJobDriver({ prefix: `${suite}-${opened}`, clock, client });
      const outbox = memoryOutboxStore({ clock });
      return Promise.resolve({
        driver: { ...driver, leases: memoryLeaseStore({ clock }) },
        outbox: () => outbox,
        transaction: memoryTransaction(outbox),
        close: () => Promise.resolve(),
      });
    },
    // `KEYS` over the namespaces this suite owns, in a teardown only: never a path a driver takes.
    async close() {
      const found: unknown = await client.send('KEYS', [`{${suite}-*`]);
      for (const key of Array.isArray(found) ? found : []) await client.send('DEL', [String(key)]);
      client.close();
    },
  };
}
