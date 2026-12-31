// The bus as one boot holds it. What is proven here is the per-role contract: a role that only
// publishes boots with NATS down and reports the bus `degraded`; a role that serves sockets
// refuses, fast and coded. Until 2026-10 every role awaited the dial, so a web pod that restarted
// during a NATS outage never served a page.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  isUltimateError,
  logger,
  markReady,
  type Role,
  readinessCheckCount,
  readyzPayload,
  resetLifecycle,
} from '@ultimat3/core';
import { installTelemetry } from '@ultimat3/core/adapter';
import { allow } from '@ultimat3/policy';
import { channel, clearChannels } from '@ultimat3/realtime';
import type { SelectTransportOptions } from '@ultimat3/realtime/server';
import {
  BUS_CONNECT_WAIT_MS,
  captureChannelPosition,
  FakeNatsBroker,
  fakeNatsConnect,
  InProcessTransport,
  publishChannelEvent,
} from '@ultimat3/realtime/server';
import { busLabel, busUseFor, DEV_BUS_WAIT_MS, selectBus } from './runtime-bus';
import { turnScheduler, turns, untilTurn } from './runtime-turns-fixture';

const ENV = { NATS_URL: 'nats://bus.test:4222' } as const;
// v31: the bus is `NATS_URL`'s alone; the section only says whether realtime runs.
const NATS = { enabled: true } as const;
const MEMORY = { enabled: true } as const;

const codeOf = (value: unknown): string =>
  isUltimateError(value) ? value.code : `not an UltimateError: ${String(value)}`;

const caught = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

const fake = (broker: FakeNatsBroker): SelectTransportOptions => ({
  connect: fakeNatsConnect(broker),
  backoff: { base: 2, max: 2, factor: 1, jitter: 'none' },
  // Each re-dial waits one turn, not 2 ms: the loop moves when the test turns it.
  scheduler: turnScheduler,
  onError: () => undefined,
});

beforeEach(() => resetLifecycle());
afterEach(() => {
  resetLifecycle();
  clearChannels();
});

describe('busUseFor', () => {
  test('a sync node serves sockets, a replicator feeds them, every other role only publishes', () => {
    expect(busUseFor(['sync'], NATS)).toBe('sockets');
    expect(busUseFor(['web', 'sync', 'worker', 'scheduler'], NATS)).toBe('sockets');
    expect(busUseFor(['replicator'], NATS)).toBe('feed');
    expect(busUseFor(['web'], NATS)).toBe('publish');
    expect(busUseFor(['worker'], NATS)).toBe('publish');
    expect(busUseFor(['scheduler'], NATS)).toBe('publish');
    expect(busUseFor([], NATS)).toBe('publish');
  });

  test('realtime.enabled: false starts no realtime role, so no role waits for the bus', () => {
    const off = { ...NATS, enabled: false };
    expect(busUseFor(['sync'], off)).toBe('publish');
    expect(busUseFor(['web', 'sync', 'replicator'], off)).toBe('publish');
  });

  test('a boot that names no roles is held to the strictest reading', () => {
    expect(busUseFor(undefined, NATS)).toBe('sockets');
  });
});

describe('selectBus().start(), for a role that only publishes', () => {
  test('boots with NATS down: degraded on /readyz?deep=1, ready on /readyz, publish refused typed', async () => {
    const broker = new FakeNatsBroker();
    broker.offline = true;
    const bus = selectBus({ env: ENV, realtime: NATS, roles: ['web'], select: fake(broker) });

    const running = await bus.start();
    markReady();
    try {
      expect(bus.use).toBe('publish');
      expect(busLabel(running.transport)).toBe('nats(connecting)');
      const shallow = readyzPayload();
      expect(shallow.status).toBe(200);
      expect(shallow.body.checks).toEqual({ transport: 'degraded' });
      expect(readyzPayload({ deep: true }).status).toBe(503);

      // The app's own publish: the typed refusal its `catch` already handles, and at once.
      const feed = channel('bus-feed', {
        params: ['orgId'],
        catchUp: { name: 'busFeedRead' },
        events: true,
        policy: allow('public'),
      });
      const refused = await caught(publishChannelEvent(feed, { orgId: 'o1' }, { kind: 'changed' }));
      expect(codeOf(refused)).toBe('X_TRANSPORT_UNAVAILABLE');

      // The bus comes back: no restart, and the same publish is delivered.
      const heard: string[] = [];
      broker.client().subscribe('x.channel.>', (message) => heard.push(message.subject));
      broker.offline = false;
      await untilTurn(() => busLabel(running.transport) === 'nats(up)', 'the dial lands');
      expect(busLabel(running.transport)).toBe('nats(up)');
      expect(readyzPayload().body.checks).toEqual({ transport: 'ok' });
      expect(readyzPayload({ deep: true }).status).toBe(200);
      await publishChannelEvent(feed, { orgId: 'o1' }, { kind: 'changed' });
      expect(heard).toEqual(['x.channel.bus-feed.o1']);
    } finally {
      await running.stop();
    }
    expect(readinessCheckCount()).toBe(0);
    expect(broker.clients).toHaveLength(1); // the test's own listener; the boot's is closed
  });

  // Claimed in the changelog and the wiki: the other half of a boot line that said `connecting`.
  test('logs `ultimate bus` with bus=nats(up) when the dial lands, and again after every recovery', async () => {
    const lines: { message: string; fields: Record<string, unknown> | undefined }[] = [];
    const info = logger.info;
    logger.info = (message: string, fields?: Record<string, unknown>): void => {
      lines.push({ message, fields });
    };
    const broker = new FakeNatsBroker();
    broker.offline = true;
    const bus = selectBus({ env: ENV, realtime: NATS, roles: ['web'], select: fake(broker) });
    const running = await bus.start();
    const said = (): unknown[] =>
      lines.filter((line) => line.message === 'ultimate bus').map((line) => line.fields);
    try {
      // Twenty re-dials against an offline broker: none of them may log the bus as up.
      await turns(20);
      expect(said()).toEqual([]);

      broker.offline = false;
      await untilTurn(() => said().length === 1, 'the bus line is logged');
      expect(said()).toEqual([{ bus: 'nats(up)', use: 'publish' }]);

      broker.drop();
      expect(busLabel(running.transport)).toBe('nats(connecting)');
      broker.restore();
      // The recovery rides `onReconnect`, told once the server holds the re-sent subscriptions — a
      // flush later, never on the restore's own tick (`nats-subscriptions.ts`).
      await untilTurn(() => said().length === 2, 'the recovery is logged');
      expect(said()).toEqual([
        { bus: 'nats(up)', use: 'publish' },
        { bus: 'nats(up)', use: 'publish' },
      ]);
    } finally {
      await running.stop();
      logger.info = info;
    }
    // Released with the boot: a later recovery of a transport nobody holds says nothing.
    expect(said()).toHaveLength(2);
  });

  test('a server with no JetStream costs a publisher nothing', async () => {
    const broker = new FakeNatsBroker();
    broker.fail('$JS.API', 1_000);
    const bus = selectBus({ env: ENV, realtime: NATS, roles: ['worker'], select: fake(broker) });
    const running = await bus.start();
    try {
      await untilTurn(() => busLabel(running.transport) === 'nats(up)', 'the dial lands');
      expect(busLabel(running.transport)).toBe('nats(up)');
      expect(broker.streams).toEqual([]);
    } finally {
      await running.stop();
    }
  });

  test('realtime.enabled: false never waits for the bus, whatever role was asked for', async () => {
    const broker = new FakeNatsBroker();
    broker.offline = true;
    const bus = selectBus({
      env: ENV,
      realtime: { ...NATS, enabled: false },
      roles: ['web', 'sync'],
      select: fake(broker),
    });
    const running = await bus.start();
    expect(busLabel(running.transport)).toBe('nats(connecting)');
    await running.stop();
  });
});

describe('selectBus().start(), for a role that serves sockets', () => {
  test('refuses the boot inside its wait, coded, and leaves nothing registered', async () => {
    const hung = Promise.withResolvers<never>();
    const bus = selectBus({
      env: ENV,
      realtime: NATS,
      roles: ['sync'],
      select: { connect: () => hung.promise, connectWithinMs: 30 },
    });

    const startedAt = performance.now();
    const refused = await caught(bus.start());

    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(codeOf(refused)).toBe('X_TRANSPORT_UNAVAILABLE');
    expect(isUltimateError(refused) ? refused.cause : '').toContain('within 30ms');
    expect(isUltimateError(refused) ? refused.fix : '').toContain('NATS_URL');
    expect(readinessCheckCount()).toBe(0);
  });

  test('once up, a lost bus FAILS readiness: a sync node cannot serve without it', async () => {
    const broker = new FakeNatsBroker();
    const bus = selectBus({ env: ENV, realtime: NATS, roles: ['sync'], select: fake(broker) });
    const running = await bus.start();
    markReady();
    try {
      expect(busLabel(running.transport)).toBe('nats(up)');
      // The node serves presence, so its dial is what creates the bucket.
      expect(broker.streams).toEqual(['KV_x_presence']);
      broker.drop();
      expect(readyzPayload().body.checks).toEqual({ transport: 'failing' });
      expect(readyzPayload().status).toBe(503);
    } finally {
      await running.stop();
    }
  });
});

// `x dev` runs every role in one process. Until 2026-10-10 its `sync` role's refusal ended the whole
// boot 15 s in — no page served — and a bus lost under a running one failed plain `/readyz`.
describe('selectBus().start(), under x dev with a role that serves sockets', () => {
  const ALL: readonly Role[] = ['web', 'sync', 'worker', 'scheduler'];

  test('boots with NATS down: the coded refusal is logged ONCE at warn, the dial goes on, and it lands with no restart', async () => {
    const warned: { message: string; fields: Record<string, unknown> | undefined }[] = [];
    const warn = spyOn(logger, 'warn').mockImplementation((message, fields) => {
      warned.push({ message, fields });
    });
    const broker = new FakeNatsBroker();
    broker.offline = true;
    const bus = selectBus({
      env: ENV,
      realtime: NATS,
      roles: ALL,
      dev: true,
      select: { ...fake(broker), connectWithinMs: 30 },
    });
    expect(bus.use).toBe('sockets');
    expect(bus.tolerant).toBe(true);

    const startedAt = performance.now();
    const running = await bus.start();
    markReady();
    try {
      expect(performance.now() - startedAt).toBeLessThan(2_000);
      expect(busLabel(running.transport)).toBe('nats(connecting)');
      const said = warned.filter((line) => line.message.startsWith('ultimate bus is away'));
      expect(said).toHaveLength(1);
      expect(said[0]?.fields?.['code']).toBe('X_TRANSPORT_UNAVAILABLE');
      expect(String(said[0]?.fields?.['cause'])).toContain('within 30ms');
      // The pages are served from this process: the bus is a degradation, never a 503.
      expect(readyzPayload().status).toBe(200);
      expect(readyzPayload().body.checks).toEqual({ transport: 'degraded' });

      broker.offline = false;
      await untilTurn(() => busLabel(running.transport) === 'nats(up)', 'the dial lands');
      expect(busLabel(running.transport)).toBe('nats(up)');
      expect(readyzPayload().body.checks).toEqual({ transport: 'ok' });
      // Still one line: the retries in between said nothing here.
      expect(warned.filter((line) => line.message.startsWith('ultimate bus is away'))).toHaveLength(
        1,
      );
    } finally {
      warn.mockRestore();
      await running.stop();
    }
    expect(readinessCheckCount()).toBe(0);
  });

  test('a bus lost under a running x dev leaves plain /readyz at 200', async () => {
    const broker = new FakeNatsBroker();
    const bus = selectBus({
      env: ENV,
      realtime: NATS,
      roles: ALL,
      dev: true,
      select: fake(broker),
    });
    const running = await bus.start();
    markReady();
    try {
      broker.drop();
      expect(readyzPayload().status).toBe(200);
      expect(readyzPayload().body.checks).toEqual({ transport: 'degraded' });
      expect(readyzPayload({ deep: true }).status).toBe(503);
    } finally {
      await running.stop();
    }
  });

  test('waits 3 s for the bus by default, never the container’s 15', () => {
    expect(DEV_BUS_WAIT_MS).toBe(3_000);
    expect(DEV_BUS_WAIT_MS).toBeLessThan(BUS_CONNECT_WAIT_MS);
  });

  test('a container is NOT tolerant, whatever its roles — and x dev is not for a publisher', () => {
    const broker = new FakeNatsBroker();
    const select = fake(broker);
    expect(selectBus({ env: ENV, realtime: NATS, roles: ['sync'], select }).tolerant).toBe(false);
    expect(selectBus({ env: ENV, realtime: NATS, roles: ALL, select }).tolerant).toBe(false);
    expect(
      selectBus({ env: ENV, realtime: NATS, roles: ['web'], dev: true, select }).tolerant,
    ).toBe(false);
  });
});

describe('selectBus(), the bus namespace', () => {
  // A deploy that names each role for its traces (`OTEL_SERVICE_NAME=shop-web`, `shop-sync`) must
  // not split the app's own bus: the namespace is the config's `name`, never the service name.
  test('two roles with different service names share one namespace: the app name', async () => {
    const broker = new FakeNatsBroker();
    const env = { ...ENV, NATS_KV_BUCKET: 'rooms', NATS_RETAINED_KV_BUCKET: 'room_positions' };
    const heard: string[] = [];
    const asSync = installTelemetry({ serviceName: 'shop-sync' });
    const sync = await selectBus({
      env,
      realtime: NATS,
      roles: ['sync'],
      app: 'shop',
      select: fake(broker),
    }).start();
    const wire: string[] = [];
    broker.client().subscribe('x.app.>', (message) => wire.push(message.subject));
    let web: Awaited<ReturnType<ReturnType<typeof selectBus>['start']>> | undefined;
    try {
      expect(broker.streams).toEqual(['KV_rooms']);
      await sync.transport.subscribe('x.cache.invalidate', (payload) => heard.push(payload));
      asSync();
      // Two boots in one process: the second registers its own readiness check.
      resetLifecycle();
      const asWeb = installTelemetry({ serviceName: 'shop-web' });
      try {
        web = await selectBus({
          env,
          realtime: NATS,
          roles: ['web'],
          app: 'shop',
          select: fake(broker),
        }).start();
        await untilTurn(
          () => busLabel(web?.transport ?? sync.transport) === 'nats(up)',
          'web dials',
        );
        await web.transport.publish('x.cache.invalidate', '["post:1"]');
        await turns(3);
        const feed = channel('runtime-bus-position', {
          params: [],
          catchUp: { name: 'runtimeBusPositionRead' },
          policy: allow('public'),
          events: true,
        });
        using puts = spyOn(web.transport.shared, 'put');
        const position = await captureChannelPosition(feed, {});
        const entries = await sync.transport.shared.entries(`channel-position:${feed.topic({})}`);
        // The bridge marks the page capture, not the shared token read by the other role.
        expect(position).toBe(`rollout:${entries[0]?.value}`);
        expect(puts).toHaveBeenCalledWith(
          `channel-position:${feed.topic({})}`,
          'position',
          entries[0]?.value,
          86_400_000,
        );
        expect(broker.streams).toEqual(['KV_rooms', 'KV_room_positions']);
      } finally {
        asWeb();
      }
      expect(heard).toEqual(['["post:1"]']);
      expect(wire).toEqual(['x.app.shop.x.cache.invalidate']);
    } finally {
      await web?.stop();
      await sync.stop();
    }
  });
});

describe('selectBus(), the cases that are not NATS', () => {
  test('the in-process bus has no state to report and registers no check', async () => {
    const bus = selectBus({ env: {}, realtime: MEMORY, roles: ['web'] });
    const running = await bus.start();
    expect(busLabel(running.transport)).toBe('in-process');
    expect(readinessCheckCount()).toBe(0);
    await running.stop();
  });

  test('a transport the host supplied is used as it is, and never closed by the boot', async () => {
    const broker = new FakeNatsBroker();
    const own = selectBus({ env: ENV, realtime: NATS, roles: ['sync'], select: fake(broker) });
    const ownRunning = await own.start();
    const supplied = ownRunning.transport;
    resetLifecycle();
    let closed = 0;
    const close = supplied.close.bind(supplied);
    supplied.close = async (): Promise<void> => {
      closed += 1;
      await close();
    };

    const bus = selectBus({ env: {}, realtime: MEMORY, roles: ['web'], override: supplied });
    const running = await bus.start();
    expect(running.transport).toBe(supplied);
    expect(running.detail).toBe('runtime override');
    await running.stop();
    expect(closed).toBe(0);
    // Stopped, not just closed: `own.start()` installed its transport as the process's channel bus,
    // and a bare `close()` left it there — the next file's `publishChannelEvent` (channel-bus.test)
    // then published on this closed NATS transport (`X_TRANSPORT_UNAVAILABLE`).
    supplied.close = close;
    await ownRunning.stop();
  });
});

// v31 dropped `realtime.transport`, so a forgotten `NATS_URL` no longer refuses: it runs the
// in-process bus. A production boot that does says so, once — never silently one node's worth of
// fanout behind a load balancer.
describe('the in-process bus in production', () => {
  const pick = (env: Record<string, string>, override?: boolean) => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      selectBus({
        env,
        realtime: { enabled: true },
        roles: ['web'],
        ...(override === true ? { override: new InProcessTransport() } : {}),
      });
      return warn.mock.calls.filter(([message]) => String(message).includes('in-process bus'));
    } finally {
      warn.mockRestore();
    }
  };

  test('is warned about, naming NATS_URL and runtime.ts transport', () => {
    const calls = pick({ NODE_ENV: 'production' });
    expect(calls).toHaveLength(1);
    const fields = JSON.stringify(calls[0]?.[1]);
    expect(fields).toContain('NATS_URL');
    expect(fields).toContain('runtime.ts');
  });

  test('without Redis it says cache invalidations stay on this replica too', () => {
    const fields = JSON.stringify(pick({ NODE_ENV: 'production' })[0]?.[1]);
    expect(fields).toContain('cache invalidations reach this replica only');
  });

  // Rung 1: REDIS_URL carries the cache hop (`runtime-cache-bus.ts`), so the warning must not
  // claim busts stay local — it names channel events and live queries, and points at the line
  // that says which bus the cache rides.
  test('with REDIS_URL it does not claim cache invalidations stay local', () => {
    for (const key of ['REDIS_URL', 'VALKEY_URL']) {
      const calls = pick({ NODE_ENV: 'production', [key]: 'redis://cache.internal:6379' });
      expect(calls).toHaveLength(1);
      const fields = JSON.stringify(calls[0]?.[1]);
      expect(fields).not.toContain('cache invalidations reach this replica only');
      expect(fields).toContain('cache.broadcast');
    }
  });

  test('is not warned about in development, with NATS_URL, or with a runtime.ts transport', () => {
    expect(pick({})).toHaveLength(0);
    expect(pick({ NODE_ENV: 'production', NATS_URL: 'nats://bus.test:4222' })).toHaveLength(0);
    expect(pick({ NODE_ENV: 'production' }, true)).toHaveLength(0);
  });
});
