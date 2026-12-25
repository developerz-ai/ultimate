// What a run says when another one keeps the template's lock: the paste that ends that connection
// reaches the server this run is on, however the run was told of it, and carries no password.

import { expect, test } from 'bun:test';
import type { SqlRunner } from './template-db';
import { acquireWorkerDatabase } from './template-db';

/** A server at whose `postgres` pid 7 has the lock, so the wait for it ends in a refusal. */
const heldBySeven = (): SqlRunner => ({
  exec: () => Promise.reject(new Error('canceling statement due to lock timeout')),
  query: async (statement) =>
    statement.includes('pg_stat_activity')
      ? [{ pid: '7', app: 'bun', client: '10.0.0.9', since: '2026-12-25' }]
      : [{ database: 'postgres', pid: '8' }],
  close: async () => undefined,
});

const refusalOf = (adminUrl: string | undefined, env: Readonly<Record<string, string>>) =>
  acquireWorkerDatabase({ adminUrl }, { env, connect: heldBySeven }).then(
    () => expect.unreachable('the lock was held'),
    (thrown: { readonly cause: string; readonly fix: string }) => thrown,
  );

const SERVER = 'postgres://ada:s3cret@db.test:6543/app?password=s3cret';
const LINE =
  "psql -h db.test -p 6543 -U ada -d postgres -c 'select pg_terminate_backend(7)'   # that run hangs";

test.each<[string, string | undefined, Readonly<Record<string, string>>]>([
  ['TEST_DATABASE_URL', undefined, { TEST_DATABASE_URL: SERVER }],
  ['DATABASE_URL', undefined, { DATABASE_URL: SERVER }],
  ['its config', SERVER, { TEST_DATABASE_URL: 'postgres://other:pw@elsewhere.test/postgres' }],
])('a run told of its server by %s names that server, never its password', async (_, url, env) => {
  const { cause, fix } = await refusalOf(url, env);
  expect(fix).toStartWith(LINE);
  expect(cause).toContain('pid 7 in database postgres');
  expect(`${cause}${fix}`).not.toContain('s3cret');
});

test('a URL that leaves the host, the port and the user out leaves them to psql too', async () => {
  const { fix } = await refusalOf('postgres:///app', {});
  expect(fix).toStartWith("psql -d postgres -c 'select pg_terminate_backend(7)'");
});
