// TEST-ONLY. A database of its own on the test server with the two roles an operator named, each
// logged in as itself: the migrator, which owns what it creates, and the serving role with its DML.

import { expect } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import { dbExecutor } from './db-executor';
import { type PartitionSeat, prepareSeat } from './partition-security-fixture';
import { raw } from './sql';

export interface PartitionDatabase {
  readonly name: string;
  readonly owner: string;
  readonly serving: string;
  /** A login of another tool on the server: no grant on any table of the app's. */
  readonly tool: string;
  readonly server: PostgresClient;
  readonly migrator: PostgresClient;
  readonly app: PostgresClient;
  readonly seat: PartitionSeat;
  /** One more connection, closed with the rest. `pooler` is a transaction pooler in front of it. */
  readonly as: (role?: string, pooler?: string) => PostgresClient;
  readonly close: () => Promise<void>;
}

/** `migrator` is the attribute that role is created with: `bypassrls` as documented, or more. */
export async function openPartitionDatabase(
  url: string,
  migrator: 'bypassrls' | 'superuser' = 'bypassrls',
): Promise<PartitionDatabase> {
  const name = probeDatabaseName('x_part_sec');
  const owner = `${name}_owner`;
  const serving = `${name}_serving`;
  const tool = `${name}_tool`;
  const opened: PostgresClient[] = [];
  const as = (role?: string, pooler?: string): PostgresClient => {
    const parsed = new URL(pooler ?? url);
    parsed.pathname = `/${name}`;
    if (role !== undefined) {
      parsed.username = role;
      parsed.password = role;
    }
    const client = postgresClient({
      url: parsed.toString(),
      profile: { max: 1 },
      // A pooler serves requests: the framework's migrate role refuses one that is not a session's.
      ...(pooler === undefined
        ? { role: 'migrate' }
        : { role: 'web', env: { DATABASE_POOLER: 'transaction' } }),
    });
    opened.push(client);
    return client;
  };
  const admin = postgresClient({ url, role: 'migrate', profile: { max: 1 } });
  await sweepProbeDatabases(
    dbExecutor(() => admin),
    name,
  );
  await admin.execute(raw(`create role ${owner} login ${migrator} password '${owner}'`));
  for (const role of [serving, tool]) {
    await admin.execute(raw(`create role ${role} login password '${role}'`));
  }
  await admin.execute(raw(`create database ${name}`));
  const close = async (): Promise<void> => {
    for (const client of opened) await client.close();
    await admin.execute(raw(`drop database if exists ${name} with (force)`));
    await admin.execute(raw(`drop role if exists ${owner}, ${serving}, ${tool}`));
    await admin.close();
  };
  try {
    const server = as();
    await server.execute(raw(`grant create, usage on schema public to ${owner}`));
    const asOwner = as(owner);
    // The one statement `docs/ops/04-datastores.md` asks of an operator.
    await asOwner.execute(
      raw(
        `alter default privileges in schema public grant select, insert, update, delete on tables to ${serving}`,
      ),
    );
    const app = as(serving);
    const seat: PartitionSeat = {
      server: async () => server,
      migrator: async () => asOwner,
      app: async () => app,
    };
    await prepareSeat(seat);
    return { name, owner, serving, tool, server, migrator: asOwner, app, seat, as, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * `client` started while a transaction of the owner's holds what `held` did. Once it waits, that
 * transaction does `then` and commits.
 */
export async function startedWhileHeld(
  database: PartitionDatabase,
  held: readonly string[],
  client: () => Promise<unknown>,
  then: readonly string[] = [],
): Promise<unknown> {
  const holder = database.as(database.owner);
  for (const statement of ['begin', ...held]) await holder.execute(raw(statement));
  const running = client().catch((error: unknown) => error);
  const waiting = async (): Promise<boolean> =>
    (
      await database.server.one<{ n: number }>(
        raw(
          `select count(*)::int as n from pg_stat_activity where datname = '${database.name}' and wait_event_type = 'Lock'`,
        ),
      )
    )?.n === 1;
  const limit = performance.now() + 4000;
  while (!(await waiting())) {
    if (performance.now() > limit) return expect.unreachable('the run never waited');
    await Bun.sleep(10); // real-clock: Postgres queues the lock, in another process
  }
  for (const statement of [...then, 'commit']) await holder.execute(raw(statement));
  return running;
}
