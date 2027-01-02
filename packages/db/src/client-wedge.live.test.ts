// Single responsibility: the node-loss probe, inverted, on a real server. A TCP proxy stops carrying
// the bytes of every connection it already holds while new ones still reach a healthy server: the
// state a pod sits in after a failover, wedged for the kernel's retransmit window. Skips unless
// `TEST_DATABASE_URL` is set.

import { afterEach, describe, expect, test } from 'bun:test';
import type { Scheduler } from '@ultimat3/core';
import type { Socket } from 'bun';
import { type PostgresClient, postgresClient } from './client';
import { checkDb } from './db-health';
import type { DbError } from './errors';
import { LOOK_MS } from './listen-look';
import { SWEEP_INTERVAL_MS, UNANSWERED_GRACE_MS } from './pool-sweep';
import { unrefSchedule } from './pool-timer';
import { sql } from './sql';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;

interface Link {
  readonly upstream: Promise<Socket<{ client: Socket<Link> }>>;
  dead: boolean;
  /** A `LISTEN` went over it. */
  listens: boolean;
}

interface Blackhole {
  readonly url: string;
  /** Every connection open now goes silent, both ways, with no FIN and no RST. */
  swallowOpenConnections(): void;
  /** Only the one that listens does, and how many that were. */
  swallowListening(): number;
  opened(): number;
  stop(): void;
}

/** Forwards bytes to `target` until told to swallow what is open. New connections stay healthy. */
function blackholeProxy(target: URL): Blackhole {
  const links = new Set<Link>();
  let opened = 0;
  const server = Bun.listen<Link>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(client) {
        opened += 1;
        const link: Link = {
          dead: false,
          listens: false,
          upstream: Bun.connect<{ client: Socket<Link> }>({
            hostname: target.hostname,
            port: Number(target.port || 5432),
            data: { client },
            socket: {
              data(socket, bytes) {
                if (!link.dead) socket.data.client.write(bytes);
              },
              close(socket) {
                if (!link.dead) socket.data.client.end();
              },
              error() {},
            },
          }),
        };
        client.data = link;
        links.add(link);
      },
      data(client, bytes) {
        const link = client.data;
        if (link.dead) return;
        link.listens ||= bytes.includes('LISTEN ');
        void link.upstream.then((upstream) => upstream.write(bytes));
      },
      close(client) {
        void client.data.upstream.then((upstream) => upstream.end());
      },
      error() {},
    },
  });
  const proxied = new URL(target);
  proxied.hostname = '127.0.0.1';
  proxied.port = String(server.port);
  return {
    url: proxied.href,
    swallowOpenConnections() {
      for (const link of links) link.dead = true;
    },
    swallowListening() {
      const listening = [...links].filter((link) => link.listens && !link.dead);
      for (const link of listening) link.dead = true;
      return listening.length;
    },
    opened: () => opened,
    stop() {
      server.stop(true);
    },
  };
}

describe.skipIf(!hasPostgres)('live · a pool whose path died recovers without a restart', () => {
  const statementTimeoutMs = 500;
  /** The sweep that judges these statements late: what `docs/ops/04-datastores.md` promises in seconds. */
  const LAST_SWEEP = 7;
  const clients: PostgresClient[] = [];
  const proxies: Blackhole[] = [];
  /**
   * The upper bound is counted in sweeps, as the pool counts it: seven timers of a second each come
   * later on a loaded machine, and a ceiling on the clock half a second above them failed there.
   * Each pool its own count: a closed one has a last timer to fire, and it does so in the next test.
   */
  const sweepCount = (): { readonly schedule: Scheduler; readonly sweeps: () => number } => {
    let fired = 0;
    const schedule: Scheduler = (fire, ms) =>
      unrefSchedule(() => {
        if (ms === SWEEP_INTERVAL_MS) fired += 1;
        fire();
      }, ms);
    return { schedule, sweeps: () => fired };
  };

  const wedged = async (): Promise<{
    client: PostgresClient;
    proxy: Blackhole;
    sweeps: () => number;
  }> => {
    const { schedule, sweeps } = sweepCount();
    const proxy = blackholeProxy(new URL(url ?? ''));
    proxies.push(proxy);
    const client = postgresClient({
      url: proxy.url,
      role: 'web',
      profile: { max: 4, statementTimeoutMs, drainTimeoutMs: 1_000 },
      schedule,
    });
    clients.push(client);
    await client.query(sql`select 1`);
    return { client, proxy, sweeps };
  };

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
    for (const proxy of proxies.splice(0)) proxy.stop();
  });

  test('the hung statement rejects inside the bound plus 7 s, and the next one answers', async () => {
    const { client, proxy, sweeps } = await wedged();
    const openedBefore = proxy.opened();
    proxy.swallowOpenConnections();

    const sweptBefore = sweeps();
    const started = performance.now();
    const caught = (await client.query(sql`select 2`).catch((error: unknown) => error)) as DbError;
    const elapsed = performance.now() - started;

    expect(caught.code).toBe('X_DB_UNAVAILABLE');
    expect(caught.cause).toContain('select 2');
    expect(elapsed).toBeGreaterThanOrEqual(statementTimeoutMs + UNANSWERED_GRACE_MS - 1);
    expect(sweeps() - sweptBefore).toBeLessThanOrEqual(LAST_SWEEP);

    const rows = await client.query<{ ok: number }>(sql`select 3 as ok`);
    expect(rows[0]?.ok).toBe(3);
    expect(proxy.opened()).toBeGreaterThan(openedBefore);
    expect((await checkDb(client)).ok).toBe(true);
  }, 20_000);

  test('a plain statement behind a full pool refuses near the acquire bound, not at the sleep', async () => {
    // The full-pool probe: this answered `ok` at 2964 ms, where reserve() refused at 304 ms.
    const client = postgresClient({
      url: url ?? '',
      role: 'web',
      profile: { max: 1, acquireTimeoutMs: 300 },
    });
    clients.push(client);
    const running = client.query(sql`select pg_sleep(3)`);

    const started = performance.now();
    const caught = (await client.query(sql`select 1`).catch((error: unknown) => error)) as DbError;
    const elapsed = performance.now() - started;

    expect(caught.code).toBe('X_DB_POOL_EXHAUSTED');
    expect(elapsed).toBeLessThan(2_500);
    await running;
  }, 20_000);

  test('transactions hung on every slot: their own bound replaces the pool', async () => {
    const proxy = blackholeProxy(new URL(url ?? ''));
    proxies.push(proxy);
    const { schedule, sweeps } = sweepCount();
    const client = postgresClient({
      url: proxy.url,
      role: 'worker',
      profile: { max: 2, statementTimeoutMs, acquireTimeoutMs: 300, drainTimeoutMs: 1_000 },
      schedule,
    });
    clients.push(client);
    const pins = [await client.reserve(), await client.reserve()];
    proxy.swallowOpenConnections();
    const sweptBefore = sweeps();
    const hung = pins.map((pin) => pin.query(sql`select 'pinned'`).catch(() => undefined));

    let askedAt = 0;
    let rows: readonly { ok: number }[] = [];
    // Each refusal before the bound is the pool being busy; past it the pins' own misses retired it.
    while (rows.length === 0) {
      askedAt = sweeps() - sweptBefore;
      rows = await client.query<{ ok: number }>(sql`select 4 as ok`).catch((error: unknown) => {
        expect((error as DbError).code).toBe('X_DB_POOL_EXHAUSTED');
        return [];
      });
    }
    expect(rows[0]?.ok).toBe(4);
    expect(askedAt).toBeLessThanOrEqual(LAST_SWEEP);
    for (const pin of pins) pin.release();
    await Promise.all(hung);
  }, 20_000);

  test('a server-side timeout never reaches the deadline, and costs no pool', async () => {
    const { client, proxy } = await wedged();
    const openedBefore = proxy.opened();

    const caught = (await client
      .query(sql`select pg_sleep(30)`)
      .catch((error: unknown) => error)) as DbError;
    expect(caught.code).toBe('X_DB_STATEMENT_TIMEOUT');

    await client.query(sql`select 1`);
    expect(proxy.opened()).toBe(openedBefore);
  }, 20_000);

  test('a LISTEN session comes back on the new pool, and carries a notification', async () => {
    const { client, proxy } = await wedged();
    let established = 0;
    const reestablished = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<string>();
    const channel = `x_wedge_${crypto.randomUUID().replaceAll('-', '_')}`;
    // Three cues: the first LISTEN, the retirement's loss cue (`redialOne` fires it at once, so a
    // waker stops trusting the dead session), then the new session's own. A notification sent
    // after the second lands on no session and is lost, as `listen.ts` says one is while down.
    await client.listen(channel, delivered.resolve, () => {
      established += 1;
      if (established === 3) reestablished.resolve();
    });

    proxy.swallowOpenConnections();
    await client.query(sql`select 2`).catch(() => undefined);
    await reestablished.promise;

    await client.query(sql`select pg_notify(${channel}, 'after')`);
    expect(await delivered.promise).toBe('after');
  }, 20_000);

  test('only the LISTEN connection goes silent, and nobody says so: it is heard again on another', async () => {
    const proxy = blackholeProxy(new URL(url ?? ''));
    proxies.push(proxy);
    const client = postgresClient({
      url: proxy.url,
      role: 'web',
      profile: { max: 2, drainTimeoutMs: 1_000 },
      // The minute between two looks, and nothing else, is not waited for.
      schedule: (fire, ms) => unrefSchedule(fire, ms === LOOK_MS ? 100 : ms),
    });
    clients.push(client);
    const channel = `x_silent_${crypto.randomUUID().replaceAll('-', '_')}`;
    const delivered = Promise.withResolvers<string>();
    let established = 0;
    await client.listen(channel, delivered.resolve, () => {
      established += 1;
    });
    await client.query(sql`select 1`);
    expect(proxy.swallowListening()).toBe(1);
    const cuesBefore = established;

    // The pool goes on answering. The cue of the loss, then the one of the new session.
    const deadline = performance.now() + 20_000;
    while (established < cuesBefore + 2 && performance.now() < deadline) {
      await client.query(sql`select 2`);
      // real-clock: the new session is dialled on the server's time
      await Bun.sleep(50);
    }
    expect(established).toBe(cuesBefore + 2);
    await client.query(sql`select pg_notify(${channel}, 'after')`);
    expect(await delivered.promise).toBe('after');
  }, 30_000);
});
