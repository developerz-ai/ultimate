// An index built ahead of a deploy, by an operator, while the migrate step runs as the app's own
// role. Postgres hides from one role WHICH index another builds, so the build read as INVALID, the
// step tried to drop it until its retries ran out, and the deploy failed. An autovacuum holds the
// very same lock on the table, and must not pass for a build.
//
// Skips unless `TEST_DATABASE_URL` is set — never `DATABASE_URL`: this file creates and drops a
// database and a role.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { postgresClient, raw } from '@ultimat3/db';
import { applyLockedSchema } from './framework-schema-apply';

const url = Bun.env['TEST_DATABASE_URL'];
const describeLive = url === undefined ? describe.skip : describe;
const PROBE_DB = probeDatabaseName('x_schema_building_probe');
const MIGRATE_ROLE = `${PROBE_DB}_migrate`;
const TIMEOUT_MS = 60_000;
const INDEX = 'x_accounts_user_id_idx';
const BUILD = `create index concurrently ${INDEX} on x_accounts (user_id)`;

const probeUrl = (role?: string): string => {
  const parsed = new URL(url ?? 'postgres://unset');
  parsed.pathname = `/${PROBE_DB}`;
  if (role !== undefined) {
    parsed.username = role;
    parsed.password = 'probe';
  }
  return parsed.href;
};

const admin = async <R = unknown>(
  statement: string,
  values: readonly unknown[] = [],
): Promise<readonly R[]> => {
  const sql = new Bun.SQL(url ?? '', { max: 1 });
  try {
    return [...(await sql.unsafe(statement, [...values]))] as R[];
  } finally {
    await sql.end();
  }
};

const dropProbe = async (): Promise<void> => {
  await admin(`drop database if exists ${PROBE_DB} with (force)`);
  await admin(`drop role if exists ${MIGRATE_ROLE}`);
};

let migrate: PostgresClient | undefined;
/** The migrate step's client: a role that owns the tables and may read nobody else's sessions. */
const db = (): PostgresClient => migrate as PostgresClient;

/** The operator, a role of their own: one pinned connection each, closed after the test. */
interface Session {
  readonly run: (statement: string) => Promise<unknown>;
  readonly end: () => Promise<void>;
}
const open: Session[] = [];
async function operator(): Promise<Session> {
  const pool = new Bun.SQL(probeUrl(), { max: 1 });
  const pinned = await pool.reserve();
  const session: Session = {
    run: (statement) => pinned.unsafe(statement, []),
    end: async () => {
      await pinned.unsafe('rollback', []).catch(() => undefined);
      pinned.release();
      await pool.end();
    },
  };
  open.push(session);
  return session;
}

const validity = async (name = INDEX): Promise<boolean | undefined> =>
  (
    await db().query<{ readonly valid: boolean }>(
      raw(`select indisvalid as valid from pg_index where indexrelid = to_regclass('${name}')`),
    )
  )[0]?.valid;

/** Starts `statement` behind an open write, which holds it at its first wait: index made, INVALID. */
async function heldBuild(statement: string, name: string) {
  const writer = await operator();
  const builder = await operator();
  await writer.run('begin');
  await writer.run(`lock table x_accounts in row exclusive mode`);
  // `then`, or the driver never sends it: its query runs once somebody waits for it.
  const building = builder.run(statement).then(() => 'built');
  const deadline = performance.now() + 10_000;
  while ((await validity(name)) === undefined) {
    expect(performance.now()).toBeLessThan(deadline);
    await Bun.sleep(20); // real-clock: a build inside Postgres, which no fake timer moves
  }
  return async (): Promise<string> => {
    await writer.run('commit');
    return building;
  };
}

/** What a concurrent build that failed leaves: the index there, INVALID, and nobody building it. */
async function leaveInvalid(): Promise<void> {
  const session = await operator();
  await session.run("insert into x_users (id, email) values (gen_random_uuid(), 'a@example.test')");
  await session.run(
    "insert into x_accounts (id, user_id, provider, provider_account_id) select gen_random_uuid(), id, 'p', '1' from x_users",
  );
  const failed = await session
    .run(BUILD.replace('(user_id)', '((1 / (length(provider) - 1)))'))
    .then(
      () => 'built',
      () => 'failed',
    );
  expect([failed, await validity()]).toEqual(['failed', false]);
}

const applied = (retries: number): Promise<string> =>
  applyLockedSchema(db(), { retries }).then(
    () => 'applied',
    (error: unknown) => String((error as { readonly code?: unknown }).code),
  );

describeLive('live · an index built by another role than the one that migrates', () => {
  beforeEach(async () => {
    await dropProbe();
    await sweepProbeDatabases({ query: admin }, PROBE_DB);
    await admin(`create role ${MIGRATE_ROLE} login password 'probe'`);
    await admin(`create database ${PROBE_DB} owner ${MIGRATE_ROLE}`);
    migrate = postgresClient({ url: probeUrl(MIGRATE_ROLE) });
    await applyLockedSchema(db());
    await db().execute(raw(`drop index ${INDEX}`));
  }, TIMEOUT_MS);

  afterEach(async () => {
    for (const session of open.splice(0)) await session.end();
    await migrate?.close();
    migrate = undefined;
    await dropProbe();
  }, TIMEOUT_MS);

  test(
    'while it is being built it is left alone, and the step goes on',
    async () => {
      const finish = await heldBuild(BUILD, INDEX);
      expect(await applied(0)).toBe('applied');
      expect(await finish()).toBe('built');
      expect(await validity()).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    'left INVALID under a vacuum it is no build: refused while the lock is held, built after',
    async () => {
      await leaveInvalid();
      const vacuum = await operator();
      await vacuum.run('begin');
      // The one lock a VACUUM and a concurrent build both hold on their table.
      await vacuum.run('lock table x_accounts in share update exclusive mode');
      expect(await applied(0)).toBe('X_FRAMEWORK_SCHEMA_FAILED');
      expect(await validity()).toBe(false);
      await vacuum.run('commit');
      expect(await applied(0)).toBe('applied');
      expect(await validity()).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    'left INVALID beside another build on its table, it waits for the next migrate step',
    async () => {
      await leaveInvalid();
      const finish = await heldBuild(
        'create index concurrently app_own_idx on x_accounts (provider)',
        'app_own_idx',
      );
      // Nothing could drop it now: the build holds the table until it ends.
      expect(await applied(0)).toBe('applied');
      expect(await validity()).toBe(false);
      expect(await finish()).toBe('built');
      expect(await applied(0)).toBe('applied');
      expect(await validity()).toBe(true);
    },
    TIMEOUT_MS,
  );
});
