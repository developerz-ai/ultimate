// Single responsibility: a Postgres database of its own for one live suite, with the auth tables, and
// the two things a race needs of it: a second connection, and a call held at a named point. Test-only,
// off `index.ts`.

import { probeDatabaseName } from '@ultimat3/core';
import {
  type DbTx,
  type IsolationLevel,
  type PostgresClient,
  type PostgresClientOptions,
  postgresClient,
  raw,
  withTransaction,
} from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { adapterWith } from './auth-fixture';
import { SQL_AUTH_SERVER_TABLES } from './authorization-server-schema';
import { type AuthError, authWriteFailed } from './errors';
import { AUTH_TABLES } from './tables';

/** Unset, every live suite skips. Never `DATABASE_URL`: these suites create and drop databases. */
export const LIVE_URL = Bun.env['TEST_DATABASE_URL'] ?? '';

/**
 * For the `beforeAll` that opens one: a database and every auth table. A tenth of a second alone, and
 * past Bun's five on a machine whose disk is busy.
 */
export const LIVE_SETUP_MS = 60_000;

export interface LiveDatabase {
  /** A pool of its own: a statement on one never shares a connection with a statement on another. */
  connect(name: string, profile?: PostgresClientOptions['profile']): PostgresClient;
  drop(): Promise<void>;
}

export async function liveDatabase(tag: string): Promise<LiveDatabase> {
  const name = probeDatabaseName(`x_auth_${tag}`);
  const admin = postgresClient({ url: LIVE_URL, applicationName: 'auth-live-admin' });
  await admin.execute(raw(`create database ${name}`));
  const own = new URL(LIVE_URL);
  own.pathname = `/${name}`;
  const opened: PostgresClient[] = [];
  const connect: LiveDatabase['connect'] = (applicationName, profile) => {
    const client = postgresClient({ url: own.href, applicationName, profile });
    opened.push(client);
    return client;
  };
  const schema = connect('auth-live-schema');
  for (const entry of [...AUTH_TABLES, SQL_AUTH_SERVER_TABLES]) {
    for (const statement of entry.split(';')) {
      if (statement.trim() !== '') await schema.execute(raw(statement));
    }
  }
  return {
    connect,
    async drop() {
      for (const client of opened) await client.close();
      await admin.execute(raw(`drop database if exists ${name} with (force)`));
      await admin.close();
    },
  };
}

export interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

export const gate = (): Gate => {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: () => resolve() };
};

/** Thrown at the end of a transaction body: everything the body wrote is rolled back. */
export const rollBack = (): AuthError => authWriteFailed('the rest of the action', 'x_users');

export interface Held {
  readonly adapter: AuthAdapter;
  /** Resolves when the call has arrived and is waiting. */
  readonly arrived: Promise<void>;
  release(): void;
}

/** `adapter`, each call of `method` waiting for the release before its statement is sent. */
export function heldBefore(
  adapter: AuthAdapter,
  method: 'createSession' | 'replacePasswordHash' | 'updateUser',
): Held {
  const arrived = gate();
  const go = gate();
  const call = Reflect.get(adapter, method, adapter) as (...args: unknown[]) => Promise<unknown>;
  const held = async (...args: unknown[]) => {
    arrived.open();
    await go.opened;
    return await call.apply(adapter, args);
  };
  return {
    adapter: adapterWith(adapter, { [method]: held }),
    arrived: arrived.opened,
    release: go.open,
  };
}

/** The code a call was refused with, or `null` when it answered. */
export const refusal = async (call: Promise<unknown>): Promise<string | null> =>
  await call.then(
    () => null,
    (error: unknown) => String(Reflect.get(Object(error), 'code')),
  );

/** Until `holds` answers true, at most five seconds: what a commit starts and nobody awaits. */
export async function until(holds: () => Promise<boolean>): Promise<boolean> {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    if (await holds()) return true;
    await Bun.sleep(5);
  }
  return false;
}

/** A transaction that has run `body` and stays open until `end` commits it. */
export async function openTransaction(
  client: PostgresClient,
  body: (tx: DbTx) => Promise<unknown>,
  options: { readonly isolation?: IsolationLevel } = {},
): Promise<{ end(): Promise<void>; undo(): Promise<void> }> {
  const [written, done] = [gate(), gate()];
  let undone = false;
  const open = withTransaction(
    async (tx) => {
      await body(tx);
      written.open();
      await done.opened;
      if (undone) throw rollBack();
    },
    { client, ...options },
  );
  await Promise.race([written.opened, open]);
  return {
    async end() {
      done.open();
      await open;
    },
    async undo() {
      undone = true;
      done.open();
      await open.catch(() => undefined);
    },
  };
}

/** Until a statement of `applicationName` is waiting for a lock, at most five seconds. */
export async function untilBlocked(watcher: PostgresClient, applicationName: string) {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    const row = await watcher.one<{ readonly n: number }>({
      text: `select count(*)::int as n from pg_stat_activity
              where application_name = $1 and wait_event_type = 'Lock'`,
      values: [applicationName],
    });
    if ((row?.n ?? 0) > 0) return true;
    await Bun.sleep(5);
  }
  return false;
}
