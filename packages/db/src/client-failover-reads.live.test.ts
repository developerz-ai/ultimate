// What no refused write tells of a failover, on a real primary and its standby: reads on connections
// that only ever read, and a LISTEN session the driver re-dialled to the old node. Skips unless
// `TEST_DATABASE_URL` and `TEST_STANDBY_URL` are set.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import { type MovingAddress, movingAddress } from './moving-address-fixture';
import { replicatedClient } from './replica-client';
import { sql } from './sql';
import { sqlState } from './sqlstate';

const primaryUrl = Bun.env['TEST_DATABASE_URL'] ?? '';
const standbyUrl = Bun.env['TEST_STANDBY_URL'] ?? '';
const CHANNEL = `x_failover_reads_${String(process.pid)}`;
const IN_THREE = [{ standby: 'in three' }];

/** `answer()` until it is `wanted` or `ms` are over: the client finds out behind its caller's back. */
async function until<T>(wanted: T, ms: number, answer: () => Promise<T>): Promise<T> {
  const end = performance.now() + ms;
  let last = await answer();
  while (last !== wanted && performance.now() < end) {
    // real-clock: the client finds out behind its caller, on two real servers
    await Bun.sleep(25);
    last = await answer();
  }
  return last;
}

describe.skipIf(primaryUrl === '' || standbyUrl === '')(
  'live · postgres · what only reads or listens after a failover',
  () => {
    const open: { close(): Promise<void> }[] = [];
    const logged: string[] = [];
    let quiet: () => void = () => undefined;

    const behind = (first: string, faster = 1): [PostgresClient, MovingAddress] => {
      const address = movingAddress(primaryUrl, first);
      const client = postgresClient({
        url: address.url,
        role: 'web',
        env: {},
        profile: { max: 8 },
        // Every wait of the client's own, `faster` times as fast.
        schedule: (run, ms) => {
          // real-clock: the client's own waits, against real servers
          const timer = setTimeout(run, ms / faster);
          timer.unref();
          return () => clearTimeout(timer);
        },
      });
      open.push(client, { close: async () => address.stop() });
      return [client, address];
    };

    /** Whether a framed read met a standby, read on the connections kept for them. */
    const framed = async (client: PostgresClient): Promise<unknown> => {
      const [row] = await client.readFramed<{ standby: unknown }>(
        { 'x.tenant': 'acme' },
        sql`select pg_is_in_recovery() as standby`,
        async () => IN_THREE,
      );
      return row?.standby;
    };

    beforeAll(() => {
      quiet = installLogSink((line) => logged.push(line));
    });
    afterEach(async () => {
      for (const one of open.splice(0)) await one.close();
      logged.length = 0;
    });
    afterAll(() => quiet());

    test('framed reads left on the old node follow the pool that reached the new primary', async () => {
      const [client, address] = behind(standbyUrl);
      // The first connection is the framed reads'. The pool dials after it, behind the first read's
      // back as well, so it reaches the primary, and no write of it is ever refused.
      address.afterNext = primaryUrl;
      expect(client.keepForFramedReads()).toBe(true);
      expect(await until(true, 3_000, () => framed(client))).toBe(true);
      expect(await client.one(sql`select pg_is_in_recovery() as standby`)).toEqual({
        standby: false,
      });
      // Two connections are kept for these reads, and the second may have reached the new primary by
      // itself: that a read met it says nothing yet of the first, which the client leaves behind the
      // caller's back.
      const moves = async (): Promise<number> => {
        await framed(client);
        return logged.filter((line) => line.includes('db.prepared_reads_moved')).length;
      };
      expect(await until(1, 3_000, moves)).toBe(1);
      expect(await until(false, 3_000, () => framed(client))).toBe(false);
      for (let read = 0; read < 10; read += 1) expect(await framed(client)).toBe(false);
      expect(await moves()).toBe(1);
    });

    test('a client that stands on the old node whole follows its address, and never wrote', async () => {
      const [client, address] = behind(standbyUrl);
      const pooled = async (): Promise<unknown> =>
        (await client.one<{ standby: unknown }>(sql`select pg_is_in_recovery() as standby`))
          ?.standby;
      expect(client.keepForFramedReads()).toBe(true);
      // Every connection of the pool is open, so none of them is ever dialled to where the address
      // leads next, and the reads kept apart take theirs on the old node as well.
      const all = Array.from({ length: 6 }, () => client.query(sql`select pg_sleep(0.2)`));
      await Promise.all(all);
      address.afterNext = primaryUrl;
      expect(await until(true, 3_000, () => framed(client))).toBe(true);
      expect(await until(false, 3_000, () => framed(client))).toBe(false);
      expect(await until(false, 3_000, pooled)).toBe(false);
      expect(logged.filter((line) => line.includes('db.pool.moved_off_standby'))).toHaveLength(1);
    });

    test('an app that reads a standby on purpose keeps its connections', async () => {
      const [client, address] = behind(standbyUrl);
      expect(client.keepForFramedReads()).toBe(true);
      await client.ping();
      expect(await until(true, 3_000, () => framed(client))).toBe(true);
      const settled = address.dials;
      const end = performance.now() + 1_000;
      while (performance.now() < end) expect(await framed(client)).toBe(true);
      expect(address.dials).toBeLessThanOrEqual(settled + 1);
      expect(logged.filter((line) => line.includes('moved'))).toEqual([]);
    });

    test('a configured replica keeps its own, even where its pool meets a primary', async () => {
      const [replica, address] = behind(primaryUrl);
      const [primary] = behind(primaryUrl);
      replicatedClient(primary, replica);
      expect(replica.keepForFramedReads()).toBe(true);
      await replica.ping();
      address.to = standbyUrl;
      expect(await until(true, 3_000, () => framed(replica))).toBe(true);
      // real-clock: no event says that the pool stays where it is
      await Bun.sleep(200);
      expect(await framed(replica)).toBe(true);
      expect(logged.filter((line) => line.includes('moved'))).toEqual([]);
    });

    test('a LISTEN the driver re-dialled to the old node hears again once the address moves', async () => {
      const [client, address] = behind(primaryUrl, 10);
      const heard: string[] = [];
      let cues = 0;
      await client.listen(
        CHANNEL,
        (payload) => heard.push(payload),
        () => (cues += 1),
      );
      await client.listen(`${CHANNEL}_b`, (payload) => heard.push(payload));
      address.to = standbyUrl;
      address.cut();
      // Long enough for the driver to be refused on the standby, again and again.
      // real-clock: a real session is ended and dialled again on the driver's own time
      await Bun.sleep(1_500);
      address.to = primaryUrl;
      const notified = async (): Promise<boolean> => {
        // A pooled connection can be on the old node as well, which refuses a write once (25006).
        await client
          .query(sql`select pg_notify(${CHANNEL}, 'one'), pg_notify(${`${CHANNEL}_b`}, 'two')`)
          .catch((error: unknown) => {
            if (sqlState(error) !== '25006') throw error;
          });
        // real-clock: a notification crosses a real server, and one that is lost has no event
        await Bun.sleep(50);
        return heard.includes('one') && heard.includes('two');
      };
      expect(await until(true, 8_000, notified)).toBe(true);
      expect(cues).toBeGreaterThan(1);
    }, 15_000);

    test('a pooled connection that dies alone costs a quiet session nothing', async () => {
      const [client] = behind(primaryUrl, 10);
      const heard: string[] = [];
      let cues = 0;
      await client.listen(
        CHANNEL,
        (payload) => heard.push(payload),
        () => (cues += 1),
      );
      await client.query(sql`select pg_terminate_backend(pg_backend_pid())`).catch(() => undefined);
      // Past the bound, ten times as fast: a session that was dialled again would have said so.
      // real-clock: no event says that nothing was dialled
      await Bun.sleep(3_000);
      expect(cues).toBe(1);
      await client.query(sql`select pg_notify(${CHANNEL}, 'still here')`);
      expect(await until(true, 2_000, async () => heard.includes('still here'))).toBe(true);
    }, 15_000);

    test('a session whose connection is half open is dialled again: the question is not put on it', async () => {
      const [client, address] = behind(primaryUrl, 10);
      const heard: string[] = [];
      let cues = 0;
      await client.listen(
        CHANNEL,
        (payload) => heard.push(payload),
        () => (cues += 1),
      );
      // real-clock: the client's own channel is one more round trip, and says nothing when it is there
      await Bun.sleep(300);
      address.freeze();
      // Another connection is lost, and the client learns nothing of the one that went silent.
      await client.query(sql`select pg_terminate_backend(pg_backend_pid())`).catch(() => undefined);
      const notified = async (): Promise<boolean> => {
        await client.query(sql`select pg_notify(${CHANNEL}, 'again')`);
        // real-clock: a notification crosses a real server, and one that is lost has no event
        await Bun.sleep(50);
        return heard.includes('again');
      };
      expect(await until(true, 8_000, notified)).toBe(true);
      expect(cues).toBeGreaterThan(1);
    }, 15_000);

    test('a subscription being dialled when the peer goes silent keeps no other there', async () => {
      const [client, address] = behind(primaryUrl, 10);
      const heard: string[] = [];
      await client.listen(CHANNEL, (payload) => heard.push(payload));
      // real-clock: the client's own channel is one more round trip, and says nothing when it is there
      await Bun.sleep(300);
      address.freeze();
      // The driver sends this one on the silent connection, and until it is answered ends none there.
      const late = client.listen(`${CHANNEL}_b`, (payload) => heard.push(payload));
      await client.query(sql`select pg_terminate_backend(pg_backend_pid())`).catch(() => undefined);
      let sent = 0;
      const notified = async (): Promise<boolean> => {
        sent += 1;
        await client.query(
          sql`select pg_notify(${CHANNEL}, ${`one ${sent}`}), pg_notify(${`${CHANNEL}_b`}, ${`two ${sent}`})`,
        );
        // real-clock: a notification crosses a real server, and one that is lost has no event
        await Bun.sleep(50);
        return heard.includes(`one ${sent}`) && heard.includes(`two ${sent}`);
      };
      expect(await until(true, 8_000, notified)).toBe(true);
      // Who asked for it is told, and no payload came twice.
      await late;
      expect(new Set(heard).size).toBe(heard.length);
    }, 15_000);
  },
);
