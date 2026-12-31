// The selector is the only thing standing between a `sync` container and an in-process transport
// that silently reaches nobody, so what is proven here is the decision itself: which transport,
// which bucket, and that the presence TTL the registry will be given is the one the bucket honours.

import { describe, expect, test } from 'bun:test';
import { frozenClock, isUltimateError } from '@ultimat3/core';
import { ManualScheduler } from './client-harness-fixture';
import { InProcessTransport } from './fanout';
import { FakeNatsBroker, fakeNatsConnect } from './nats-fake';
import { NatsTransport } from './nats-transport';
import {
  DEFAULT_PRESENCE_BUCKET,
  DEFAULT_PRESENCE_TTL_MS,
  selectTransport,
  TRANSPORT_ENV_KEYS,
} from './transport-env';
import { untilTurn } from './turns-fixture';

const URL = 'nats://bus.test:4222';

const codeOf = (value: unknown): string =>
  isUltimateError(value) ? value.code : `not an UltimateError: ${String(value)}`;

const caught = (run: () => unknown): unknown => {
  try {
    run();
    return undefined;
  } catch (error) {
    return error;
  }
};

/** A selection wired to an in-memory bus, so `connect()` is a real dial with no network. */
function onBus(env: Record<string, string | undefined>): {
  broker: FakeNatsBroker;
  selection: ReturnType<typeof selectTransport>;
} {
  const broker = new FakeNatsBroker();
  return {
    broker,
    selection: selectTransport(env, {
      clock: frozenClock(0),
      connect: fakeNatsConnect(broker),
    }),
  };
}

describe('selectTransport', () => {
  test('memory with no bus url is the in-process transport, and says what would change it', () => {
    const selection = selectTransport({});

    expect(selection.transport).toBeInstanceOf(InProcessTransport);
    expect(selection.mode).toBe('embedded');
    expect(selection.detail).toContain('NATS_URL');
    // Nothing is stored on a bus, so naming a bucket would be a bucket nobody creates.
    expect(selection.bucket).toBeNull();
  });

  test('a blank NATS_URL is unset, not a url', () => {
    expect(selectTransport({ NATS_URL: '   ' }).mode).toBe('embedded');
  });

  test('nats reads the url, and reports the key rather than the credential', () => {
    const selection = selectTransport({ NATS_URL: 'nats://user:secret@bus.test:4222' });

    expect(selection.transport).toBeInstanceOf(NatsTransport);
    expect(selection.mode).toBe('external');
    expect(selection.detail).toBe('NATS_URL');
    expect(selection.detail).not.toContain('secret');
  });

  test('the bucket defaults, and NATS_KV_BUCKET names another one', () => {
    expect(selectTransport({ NATS_URL: URL }).bucket).toBe(DEFAULT_PRESENCE_BUCKET);
    expect(selectTransport({ NATS_URL: URL, NATS_KV_BUCKET: 'postly' }).bucket).toBe('postly');
  });

  test('a bucket name that cannot be a subject is refused at selection, not at first write', () => {
    const error = caught(() => selectTransport({ NATS_URL: URL, NATS_KV_BUCKET: 'x.presence' }));

    expect(codeOf(error)).toBe('X_TRANSPORT_PROTOCOL');
    expect(isUltimateError(error) ? error.fix : '').toContain('NATS_KV_BUCKET');
  });

  test('the presence TTL travels with the transport that derived the bucket age from it', () => {
    expect(selectTransport({}).presenceTtlMs).toBe(DEFAULT_PRESENCE_TTL_MS);
    expect(selectTransport({ NATS_URL: URL }, { presenceTtlMs: 5_000 }).presenceTtlMs).toBe(5_000);
  });

  test('selection is pure: constructing the bus touches no socket until connect()', async () => {
    const { broker, selection } = onBus({ NATS_URL: URL });

    expect(broker.clients).toHaveLength(0);
    await selection.connect();

    expect(broker.clients).toHaveLength(1);
    await selection.transport.close();
  });

  test('connect() creates the KV bucket presence needs, under the selected name', async () => {
    const { broker, selection } = onBus({ NATS_URL: URL, NATS_KV_BUCKET: 'postly' });
    await selection.connect();

    // The whole point of naming the bucket: two apps on one cluster keep separate presence.
    expect(broker.streamConfig('KV_postly')).toBeDefined();
    expect(broker.streamConfig(`KV_${DEFAULT_PRESENCE_BUCKET}`)).toBeUndefined();
    await selection.transport.close();
  });

  test('the bucket the bus creates outlives the TTL the registry will be given', async () => {
    // Above the bucket's own one-minute floor on purpose: at the default the floor alone would
    // satisfy this, and a TTL that never reached the transport would still read as correct.
    const broker = new FakeNatsBroker();
    const selection = selectTransport(
      { NATS_URL: URL },
      {
        presenceTtlMs: 120_000,
        clock: frozenClock(0),
        connect: fakeNatsConnect(broker),
      },
    );
    await selection.connect();

    // Nanoseconds, and never below the presence TTL: a bucket that aged out first would drop a
    // member the registry still counts as present, with no leave and nothing to read.
    const maxAge = Number(broker.streamConfig(`KV_${DEFAULT_PRESENCE_BUCKET}`)?.['max_age'] ?? 0);
    expect(maxAge).toBeGreaterThanOrEqual(selection.presenceTtlMs * 1_000_000);
    await selection.transport.close();
  });

  test('the app it is given names the subjects, and legacySubjects reaches the transport', async () => {
    const broker = new FakeNatsBroker();
    const wire: string[] = [];
    broker.client().subscribe('>', (message) => wire.push(message.subject));
    const selection = selectTransport(
      { NATS_URL: URL },
      {
        clock: frozenClock(0),
        connect: fakeNatsConnect(broker),
        app: 'shop',
        legacySubjects: false,
      },
    );
    await selection.connect();
    await selection.transport.publish('x.change.posts.org-1', '{}');

    expect(wire.filter((subject) => subject.includes('x.change'))).toEqual([
      'x.app.shop.x.change.posts.org-1',
    ]);
    await selection.transport.close();
  });

  describe('NATS_LEGACY_SUBJECTS', () => {
    /** The bare subjects a selection publishes on, as a pre-namespace node would hear them. */
    const bareCopies = async (env: Record<string, string>): Promise<readonly string[]> => {
      const broker = new FakeNatsBroker();
      const bare: string[] = [];
      broker.client().subscribe('x.change.>', (message) => bare.push(message.subject));
      const selection = selectTransport(
        { NATS_URL: URL, ...env },
        { clock: frozenClock(0), connect: fakeNatsConnect(broker), app: 'shop' },
      );
      await selection.connect();
      await selection.transport.publish('x.change.posts.org-1', '{}');
      await selection.transport.close();
      return bare;
    };

    test('unset, blank, 1, true or on: the rollout bridge stays on', async () => {
      for (const value of [undefined, '', ' ', '1', 'true', 'on', 'TRUE']) {
        const env: Record<string, string> =
          value === undefined ? {} : { NATS_LEGACY_SUBJECTS: value };
        expect([value, await bareCopies(env)]).toEqual([value, ['x.change.posts.org-1']]);
      }
    });

    test('0, false or off: no bare copy leaves this process', async () => {
      for (const value of ['0', 'false', 'off', 'False']) {
        expect([value, await bareCopies({ NATS_LEGACY_SUBJECTS: value })]).toEqual([value, []]);
      }
    });

    test('an option the boot passes wins over the env', async () => {
      const broker = new FakeNatsBroker();
      const bare: string[] = [];
      broker.client().subscribe('x.change.>', (message) => bare.push(message.subject));
      const selection = selectTransport(
        { NATS_URL: URL, NATS_LEGACY_SUBJECTS: '1' },
        { clock: frozenClock(0), connect: fakeNatsConnect(broker), legacySubjects: false },
      );
      await selection.connect();
      await selection.transport.publish('x.change.posts.org-1', '{}');
      await selection.transport.close();
      expect(bare).toEqual([]);
    });

    test('anything else is refused at selection, coded, naming the variable and the spellings', () => {
      const refused = caught(() =>
        selectTransport({ NATS_URL: URL, NATS_LEGACY_SUBJECTS: 'nope' }, { app: 'shop' }),
      );
      expect(codeOf(refused)).toBe('X_TRANSPORT_PROTOCOL');
      const said = isUltimateError(refused) ? `${refused.cause} | ${refused.fix}` : '';
      expect(said).toContain('NATS_LEGACY_SUBJECTS');
      expect(said).toContain('NATS_LEGACY_SUBJECTS=0');
    });

    test('read even with no NATS_URL: a typo is refused on the rung before the bus, too', () => {
      expect(codeOf(caught(() => selectTransport({ NATS_LEGACY_SUBJECTS: 'yes please' })))).toBe(
        'X_TRANSPORT_PROTOCOL',
      );
    });
  });

  test('an embedded connect() resolves: there is nothing to reach', async () => {
    await selectTransport({}).connect();
  });

  // The env IS the bus since 31.0.0: no config key to agree with, so no mismatch to refuse. Any
  // other variable is not read — an app naming its own is `transport` in its runtime.ts.
  test('only NATS_URL selects NATS; another variable selects nothing', () => {
    expect(selectTransport({ BUS_URL: URL }).mode).toBe('embedded');
    expect(selectTransport({ NATS_URL: URL }).mode).toBe('external');
  });

  test('the in-process detail names both ways off it, and no config key', () => {
    const { detail } = selectTransport({});
    expect(detail).toContain('NATS_URL');
    expect(detail).toContain('apps/<app>/runtime.ts');
    expect(detail).not.toContain('realtime.transport');
  });

  // What the process DOES with the bus decides whether its boot waits for it. Until 2026-10 every
  // role awaited the dial and the JetStream bucket, so a web pod restarting while NATS was down
  // never served a page — for a bus it only publishes "re-read" events to.
  test("use: 'publish' connects in the background: connect() resolves with the bus down", async () => {
    const broker = new FakeNatsBroker();
    broker.offline = true;
    const timers = new ManualScheduler();
    const selection = selectTransport(
      { NATS_URL: URL },
      {
        use: 'publish',
        clock: frozenClock(0),
        connect: fakeNatsConnect(broker),
        backoff: { base: 2, max: 2, factor: 1, jitter: 'none' },
        scheduler: timers.schedule,
        onError: () => undefined,
      },
    );

    await selection.connect();
    expect(selection.use).toBe('publish');
    expect(selection.state()).toBe('connecting');
    const refused = await selection.transport.publish('x.channel.feed', '{}').then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(codeOf(refused)).toBe('X_TRANSPORT_UNAVAILABLE');

    // The background dial was refused and is parked on its backoff, on the scheduler handed in.
    await untilTurn(() => timers.pending !== null, 'the refused dial armed its backoff');
    expect(timers.pending).toBe(2);
    broker.offline = false;
    timers.fire();
    await untilTurn(() => selection.state() === 'up', 'the dial after the bus came back');
    expect(selection.state()).toBe('up');
    // A publisher never reads presence, so it asks JetStream for nothing.
    expect(broker.streams).toEqual([]);
    await selection.transport.close();
  });

  test("use: 'feed' awaits the dial and creates no bucket: a replicator serves no presence", async () => {
    const broker = new FakeNatsBroker();
    const selection = selectTransport(
      { NATS_URL: URL },
      {
        use: 'feed',
        clock: frozenClock(0),
        connect: fakeNatsConnect(broker),
      },
    );
    await selection.connect();

    expect(selection.state()).toBe('up');
    expect(broker.streams).toEqual([]);
    await selection.transport.close();
  });

  test("use: 'sockets' is the default and stays a hard dependency, refused within its wait", async () => {
    const broker = new FakeNatsBroker();
    const hung = Promise.withResolvers<never>();
    const selection = selectTransport(
      { NATS_URL: URL },
      {
        clock: frozenClock(0),
        connect: () => hung.promise,
        connectWithinMs: 30,
      },
    );
    expect(selection.use).toBe('sockets');

    const refused = await selection.connect().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(codeOf(refused)).toBe('X_TRANSPORT_UNAVAILABLE');
    const said = isUltimateError(refused) ? `${refused.cause} | ${refused.fix}` : '';
    expect(said).toContain('within 30ms');
    // The variable to check, what this process needs it for, and which roles do not.
    expect(said).toContain('NATS_URL');
    expect(said).toContain('serves sockets');
    expect(said).not.toContain('bus.test:4222/');
    expect(broker.clients).toHaveLength(0);
    await selection.transport.close();
  });

  test('the in-process bus is always up, whatever the use', async () => {
    const selection = selectTransport({}, { use: 'publish' });
    await selection.connect();
    expect(selection.state()).toBe('up');
  });

  test('the keys it reads are exactly these', () => {
    expect([...TRANSPORT_ENV_KEYS]).toEqual([
      'NATS_URL',
      'NATS_KV_BUCKET',
      'NATS_RETAINED_KV_BUCKET',
      'NATS_LEGACY_SUBJECTS',
    ]);
  });

  test('a companion override preserves both presence buckets after a default name collision', async () => {
    const broker = new FakeNatsBroker();
    const connect = fakeNatsConnect(broker);
    const select = (bucket: string, retained?: string) =>
      selectTransport(
        { NATS_URL: URL, NATS_KV_BUCKET: bucket, NATS_RETAINED_KV_BUCKET: retained },
        { connect },
      ).transport;
    const shop = select('shop', '   ');
    const other = select('shop_retained');
    const override = select('shop', ' custom_positions ');
    const key = 'channel-position:room';
    try {
      await shop.shared.put('presence.room', 'member', 'shop', 30_000);
      await other.shared.put('presence.room', 'member', 'other', 30_000);
      const before = broker.streams.map((name) => broker.streamConfig(name));
      await expect(shop.shared.entries(key)).rejects.toMatchObject({
        code: 'X_TRANSPORT_PROTOCOL',
      });
      await override.shared.put(key, 'position', 'current', 86_400_000);
      expect(await override.shared.touch(key, 'position', 86_400_000)).toBe(true);
      expect((await override.shared.entries(key))[0]?.value).toBe('current');
      await override.shared.drop(key, 'position');
      expect(await override.shared.entries(key)).toEqual([]);
      expect(broker.streams).toEqual(['KV_shop', 'KV_shop_retained', 'KV_custom_positions']);
      expect(broker.streams.slice(0, 2).map((name) => broker.streamConfig(name))).toEqual(before);
      expect((await shop.shared.entries('presence.room'))[0]?.value).toBe('shop');
      expect((await other.shared.entries('presence.room'))[0]?.value).toBe('other');
    } finally {
      await Promise.all([shop.close(), other.close(), override.close()]);
    }
  });

  test.each([
    { retention: 'interest' },
    { retention: 'workqueue' },
    { max_msgs: 1, discard: 'old' },
    { max_bytes: 1024, discard: 'old' },
  ])('refuses early eviction at a valid retained age: %j', async (config) => {
    const broker = new FakeNatsBroker();
    const client = broker.client();
    await client.request(
      '$JS.API.STREAM.CREATE.KV_channel_positions',
      new TextEncoder().encode(
        JSON.stringify({
          name: 'KV_channel_positions',
          subjects: ['$KV.channel_positions.>'],
          max_age: 86_400_000_000_000,
          ...config,
        }),
      ),
    );
    const { transport } = selectTransport(
      { NATS_URL: URL, NATS_RETAINED_KV_BUCKET: 'channel_positions' },
      { connect: fakeNatsConnect(broker) },
    );
    try {
      await expect(transport.shared.entries('channel-position:room')).rejects.toMatchObject({
        code: 'X_TRANSPORT_PROTOCOL',
      });
    } finally {
      await transport.close();
      await client.close();
    }
  });

  test.each([
    ['shop_positions', 'shop.positions'],
    ['channel_positions', 'channel_positions'],
  ])('the suggested retained name avoids presence %s', (presence, retained) => {
    const error = caught(() =>
      selectTransport({
        NATS_URL: URL,
        NATS_KV_BUCKET: presence,
        NATS_RETAINED_KV_BUCKET: retained,
      }),
    );
    expect(isUltimateError(error)).toBe(true);
    if (!isUltimateError(error)) return expect.unreachable('expected a coded refusal');
    const candidate = /NATS_RETAINED_KV_BUCKET=([a-zA-Z0-9_-]+)/.exec(error.fix)?.[1];
    expect(candidate).toBeDefined();
    expect(candidate).not.toBe(presence);
    expect(() =>
      selectTransport({
        NATS_URL: URL,
        NATS_KV_BUCKET: presence,
        NATS_RETAINED_KV_BUCKET: candidate,
      }),
    ).not.toThrow();
  });

  test('an invalid or equal companion is refused before connecting', () => {
    const broker = new FakeNatsBroker();
    for (const retained of ['bad.name', 'shop']) {
      const error = caught(() =>
        selectTransport(
          { NATS_URL: URL, NATS_KV_BUCKET: 'shop', NATS_RETAINED_KV_BUCKET: retained },
          { connect: fakeNatsConnect(broker) },
        ),
      );
      expect(error).toMatchObject({
        code: 'X_TRANSPORT_PROTOCOL',
        fix: expect.stringContaining('NATS_RETAINED_KV_BUCKET'),
      });
    }
    expect(broker.clients).toEqual([]);
  });
});
