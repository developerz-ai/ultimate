// A pool left on a demoted primary, on real servers: a relay that hands its first connections to a
// standby and every later one to the primary, as an address does once a failover settled. Skips
// unless `TEST_DATABASE_URL` and `TEST_STANDBY_URL` are set.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { installLogSink, probeDatabaseName } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import type { DbError } from './errors';
import { type MovingAddress, movingAddress } from './moving-address-fixture';
import { replicatedClient } from './replica-client';
import { raw, sql } from './sql';
import { sqlState } from './sqlstate';
import { withTransaction } from './transaction';

const primaryUrl = Bun.env['TEST_DATABASE_URL'] ?? '';
const standbyUrl = Bun.env['TEST_STANDBY_URL'] ?? '';
const TABLE = probeDatabaseName('x_failover');

const stateOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'written',
    (error: unknown) => sqlState(error) ?? (error as DbError).code,
  );

/** Writes until one lands or 3 s are over: the pool asks its question behind the caller's back. */
async function writtenWithin(write: () => Promise<unknown>): Promise<string> {
  const until = performance.now() + 3_000;
  let last = '';
  while (last !== 'written' && performance.now() < until) {
    last = await stateOf(write());
    // real-clock: two real servers, and a pool that dials the next one on its own time
    await Bun.sleep(25);
  }
  return last;
}

describe.skipIf(primaryUrl === '' || standbyUrl === '')(
  'live · postgres · a pool on a demoted primary',
  () => {
    let admin: PostgresClient;
    const open: { close(): Promise<void> }[] = [];
    const logged: string[] = [];
    let quiet: () => void = () => undefined;
    const write = sql`insert into ${raw(TABLE)} values (1)`;

    const onDemoted = (max: number): [PostgresClient, MovingAddress] => {
      const address = movingAddress(primaryUrl, standbyUrl);
      const client = postgresClient({ url: address.url, role: 'web', env: {}, profile: { max } });
      open.push(client, { close: async () => address.stop() });
      return [client, address];
    };

    beforeAll(async () => {
      quiet = installLogSink((line) => logged.push(line));
      admin = postgresClient({ url: primaryUrl, role: 'web', env: {}, profile: { max: 1 } });
      await admin.execute(raw(`create table ${TABLE} (id int)`));
      const standby = postgresClient({
        url: standbyUrl,
        role: 'web',
        env: {},
        profile: { max: 1 },
      });
      open.push(standby);
      const replayed = sql`select to_regclass(${TABLE}) is not null as there`;
      const until = performance.now() + 5_000;
      while (!(await standby.one<{ there: boolean }>(replayed))?.there) {
        if (performance.now() > until) expect.unreachable('the standby never replayed the table');
        // real-clock: a real standby replays on its own time
        await Bun.sleep(25);
      }
    });

    afterEach(async () => {
      for (const one of open.splice(0)) await one.close();
      logged.length = 0;
    });

    afterAll(async () => {
      await admin.execute(raw(`drop table if exists ${TABLE}`));
      await admin.close();
      quiet();
    });

    test('a refused write moves the pool: the next connections reach the new primary', async () => {
      const [client, address] = onDemoted(2);
      expect(await client.one(sql`select pg_is_in_recovery() as standby`)).toEqual({
        standby: true,
      });
      address.to = primaryUrl;
      expect(await stateOf(client.execute(write))).toBe('25006');
      expect(await writtenWithin(() => client.execute(write))).toBe('written');
      expect(logged.filter((line) => line.includes('db.pool.moved_off_standby'))).toHaveLength(1);
    });

    test('a transaction finds out on the connection it held', async () => {
      const [client, address] = onDemoted(2);
      const inTransaction = (held?: () => void) =>
        withTransaction(
          async (tx) => {
            // BEGIN was answered, so the connection is the old node's whatever the address says now.
            held?.();
            await tx.execute(write);
          },
          { client },
        );
      const switched = () => {
        address.to = primaryUrl;
      };
      expect(await stateOf(inTransaction(switched))).toBe('25006');
      expect(await writtenWithin(inTransaction)).toBe('written');
    });

    test('while the address still leads to the standby, writes do not dial without end', async () => {
      const [client, address] = onDemoted(2);
      const until = performance.now() + 1_000;
      while (performance.now() < until) {
        await Promise.all([stateOf(client.execute(write)), stateOf(client.execute(write))]);
      }
      // The first pool's two, and the one replacement this second allows.
      expect(address.dials).toBeLessThanOrEqual(4);
    });

    test('a write refused by its own read-only transaction moves nothing', async () => {
      const address = movingAddress(primaryUrl, primaryUrl);
      const client = postgresClient({
        url: address.url,
        role: 'web',
        env: {},
        profile: { max: 1 },
      });
      open.push(client, { close: async () => address.stop() });
      {
        using pin = await client.reserve();
        await pin.execute(raw('begin read only'));
        expect(await stateOf(pin.execute(write))).toBe('25006');
        await pin.execute(raw('rollback'));
      }
      expect(await stateOf(client.execute(write))).toBe('written');
      expect(address.dials).toBe(1);
    });

    test('a replica is a standby on purpose: a misrouted write leaves its pool alone', async () => {
      const [replica, address] = onDemoted(1);
      replicatedClient(admin, replica);
      for (let n = 0; n < 5; n += 1) expect(await stateOf(replica.execute(write))).toBe('25006');
      await replica.ping();
      expect(address.dials).toBe(1);
    });
  },
);
