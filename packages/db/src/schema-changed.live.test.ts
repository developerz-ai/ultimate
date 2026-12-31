// What a migration tells the sessions that listen, on Postgres: each commit and each rollback is
// announced after it landed, a failure that may have committed part is too, and a role refused
// `pg_notify` still announces. Row security's reading depends on it (`row-security-reach-live.ts`).
// Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import { listenProof } from './listen-proof';
import { migrate, rollback } from './migrate';
import { unrefSchedule } from './pool-timer';
import {
  announceSchemaChange,
  SCHEMA_CHANGE_AFTER_FAILURE,
  SCHEMA_CHANGED_CHANNEL,
} from './schema-changed';
import { raw, sql } from './sql';
import { sqlState } from './sqlstate';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
// A database and a role of this run's own: one test revokes a right from everyone in it.
const DATABASE = probeDatabaseName('x_announce');
const ROLE = `${DATABASE}_app`;

const inDatabase = (base: string, role?: string): string => {
  const next = new URL(base);
  next.pathname = `/${DATABASE}`;
  if (role !== undefined) {
    next.username = role;
    next.password = role;
  }
  return next.toString();
};

describe.skipIf(!hasPostgres)('live · postgres · schema change announcements', () => {
  let server: PostgresClient;
  let admin: PostgresClient;
  let app: PostgresClient;

  beforeAll(async () => {
    server = postgresClient({ url: url ?? '', role: 'migrate', profile: { max: 1 } });
    await server.execute(raw(`drop database if exists ${DATABASE} with (force)`));
    await server.execute(raw(`drop role if exists ${ROLE}`));
    await server.execute(raw(`create database ${DATABASE}`));
    await server.execute(
      raw(`create role ${ROLE} login password '${ROLE}' nosuperuser nobypassrls`),
    );
    admin = postgresClient({ url: inDatabase(url ?? ''), role: 'migrate', profile: { max: 1 } });
    app = postgresClient({ url: inDatabase(url ?? '', ROLE), role: 'web', profile: { max: 1 } });
  });

  afterAll(async () => {
    // Each client only if setup reached it, and the server's drops whatever came before failed.
    try {
      await app?.close();
      await admin?.close();
    } finally {
      await server.execute(raw(`drop database if exists ${DATABASE} with (force)`));
      await server.execute(raw(`drop role if exists ${ROLE}`));
      await server.close();
    }
  });

  test('a migration and its rollback each announce the schema change to a listening session', async () => {
    // What the catalog says when each announcement lands: a listener must never read it before
    // the migration that announced it committed.
    const present: Promise<boolean>[] = [];
    let next = Promise.withResolvers<void>();
    const subscription = await app.listen(SCHEMA_CHANGED_CHANNEL, () => {
      present.push(
        app
          .one<{ present: boolean }>(
            sql`select to_regclass('x_announce_ledger_probe') is not null as present`,
          )
          .then((row) => row?.present === true),
      );
      next.resolve();
    });
    /** The next notification, or `'missed'` after 5 s: the cleanup below runs either way. */
    const nextOrMissed = async (): Promise<string> => {
      const missed = Promise.withResolvers<string>();
      // real-clock: the notification crosses to another session, on the server's time.
      const timer = setTimeout(() => missed.resolve('missed'), 5_000);
      const answer = await Promise.race([next.promise.then(() => 'heard'), missed.promise]);
      clearTimeout(timer);
      next = Promise.withResolvers<void>();
      return answer;
    };
    const probe = {
      id: '20990101000000_x_announce_ledger_probe',
      name: 'x_announce_ledger_probe',
      up: 'create table x_announce_ledger_probe (id int)',
      down: 'drop table x_announce_ledger_probe',
    };
    try {
      await migrate({ migrations: [probe], appVersion: '0.0.0-test', client: admin });
      expect(await nextOrMissed()).toBe('heard');
      // Read before the rollback starts, so the rollback cannot commit under this probe.
      expect(await present[0]).toBe(true);
      await rollback({ migrations: [probe], client: admin });
      expect(await nextOrMissed()).toBe('heard');
      expect(await present[1]).toBe(false);
    } finally {
      await subscription.unlisten();
      await admin.execute(raw(`delete from x_migrations where id = '${probe.id}'`));
    }
  });

  test('a role without EXECUTE on pg_notify still announces: NOTIFY is a command, not a call', async () => {
    await admin.execute(
      raw('revoke execute on function pg_catalog.pg_notify(text, text) from public'),
    );
    const heard = Promise.withResolvers<string>();
    const subscription = await app.listen(SCHEMA_CHANGED_CHANNEL, (payload) => {
      heard.resolve(payload);
    });
    try {
      const refused = await app
        .query(sql`select pg_catalog.pg_notify(${SCHEMA_CHANGED_CHANNEL}, '')`)
        .then(() => 'sent', sqlState);
      expect(refused).toBe('42501');
      await announceSchemaChange(app, SCHEMA_CHANGE_AFTER_FAILURE);
      // real-clock: the notification crosses to another session, on the server's time.
      const timer = setTimeout(() => heard.resolve('missed'), 5_000);
      expect(await heard.promise).toBe(SCHEMA_CHANGE_AFTER_FAILURE);
      clearTimeout(timer);
      // And its client can still prove a LISTEN session alive: refused, it would ask for good.
      const proof = listenProof((statement) => app.execute(statement), unrefSchedule);
      const proving = await app.listen(proof.channel, proof.heard);
      expect(await proof.ask()).toBe('heard');
      await proving.unlisten();
    } finally {
      await subscription.unlisten();
      await admin.execute(
        raw('grant execute on function pg_catalog.pg_notify(text, text) to public'),
      );
    }
  });

  test('a failed migration outside a transaction still announces: part of it may have committed', async () => {
    // The failure's own announcement, told apart by its payload from the committed statement's.
    const heard = Promise.withResolvers<void>();
    const subscription = await app.listen(SCHEMA_CHANGED_CHANNEL, (payload) => {
      if (payload === SCHEMA_CHANGE_AFTER_FAILURE) heard.resolve();
    });
    const half = {
      id: '20990101000001_x_announce_half',
      name: 'x_announce_half',
      up: '-- transaction: false\ncreate table x_announce_half (id int);\nselect 1/0;',
      down: 'drop table if exists x_announce_half',
    };
    try {
      const failed = await migrate({
        migrations: [half],
        appVersion: '0.0.0-test',
        client: admin,
      }).catch((error: unknown) => error);
      // Failed at its second statement, after the first committed outside any transaction.
      expect(sqlState(failed)).toBe('22012');
      const missed = Promise.withResolvers<string>();
      // real-clock: the notification crosses to another session, on the server's time.
      const timer = setTimeout(() => missed.resolve('missed'), 5_000);
      expect(await Promise.race([heard.promise.then(() => 'heard'), missed.promise])).toBe('heard');
      clearTimeout(timer);
      const created = await admin.one<{ present: boolean }>(
        sql`select to_regclass('x_announce_half') is not null as present`,
      );
      expect(created).toEqual({ present: true });
    } finally {
      await subscription.unlisten();
      await admin.execute(raw('drop table if exists x_announce_half'));
    }
  });
});
