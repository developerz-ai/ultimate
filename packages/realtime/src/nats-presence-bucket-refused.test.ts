// The shared set's age limit when the server does not raise it: too busy, nobody to ask, or not
// allowed. The node goes on, asks again where that can help, and says it once.

import { describe, expect, test } from 'bun:test';
import { TransportForbiddenError, TransportUnavailableError } from './errors';
import {
  type BucketRig,
  bucketRigs,
  busy,
  DAY,
  HOUR,
  MINUTE,
  membersOf,
  NS,
  type OnAsk,
  oldConfig,
  STREAM,
} from './nats-bucket-rig-fixture';
import type { NatsMessage } from './nats-client';
import type { NatsTransportOptions } from './nats-transport-options';
import { turns } from './replicator-rig-fixture';

const { refusals, rig } = bucketRigs();

describe('a server that cannot raise it just now', () => {
  test.each([
    ['is busy', () => busy()],
    [
      'does not answer in time',
      () => {
        throw new TransportUnavailableError({ transport: 'nats', reason: 'no answer in 5000ms' });
      },
    ],
  ])('one that %s is asked again, and nobody is told it was a permission', async (_, answer) => {
    const { asked, hook, bus, stream, limitMs, wait } = rig();
    await stream(oldConfig());
    let refuse = 1;
    hook.onAsk = (call) => (call === 'UPDATE' && refuse-- > 0 ? answer() : undefined);
    const node = bus();
    await node.shared.put('room', 'ada', 'here', 6 * HOUR);
    expect(limitMs()).toBe(MINUTE);
    const [{ cause } = {}] = refusals();
    expect(cause).toMatch(/temporarily unavailable|no answer in 5000ms/);
    expect(cause).toContain('asked again');
    expect(cause).not.toContain('may not');

    await wait(30_000);

    expect(asked.filter((call) => call === 'UPDATE')).toHaveLength(2);
    expect(limitMs()).toBeGreaterThan(DAY);
    expect(await membersOf(node)).toEqual(['ada']);
  });

  test.each(['dial', 'first-use'] as const)(
    'is asked as soon as the connection is back, though nobody writes again (%s)',
    async (presenceBucket) => {
      const { broker, hook, bus, stream, limitMs } = rig();
      await stream(oldConfig());
      hook.onAsk = (call) => (call === 'UPDATE' ? busy() : undefined);
      await bus({ presenceBucket }).shared.put('room', 'ada', 'here', 6 * HOUR);
      hook.onAsk = () => undefined;

      broker.drop();
      broker.restore();
      await turns(50);
      expect(limitMs()).toBeGreaterThan(DAY);
    },
  );

  test('is asked for the longest key put meanwhile, not for the one that met it', async () => {
    const { hook, bus, stream, limitMs, wait } = rig();
    await stream(oldConfig());
    hook.onAsk = (call) => (call === 'UPDATE' ? busy() : undefined);
    const node = bus();
    await node.shared.put('room', 'ada', 'here', 6 * HOUR);
    await node.shared.put('room', 'bob', 'here', 10 * DAY);
    hook.onAsk = () => undefined;
    await wait(30_000);
    expect(limitMs()).toBeGreaterThan(10 * DAY);
  });

  test('for hours: at growing delays, on one line, and not past the close', async () => {
    const { asked, armed, hook, bus, stream, wait } = rig();
    await stream(oldConfig());
    hook.onAsk = (call) => (call === 'UPDATE' ? busy() : undefined);
    const node = bus();
    await node.shared.put('room', 'ada', 'here', 6 * HOUR);
    for (let minute = 0; minute < 180; minute += 1) await wait(MINUTE);

    const tries = asked.filter((call) => call === 'UPDATE').length;
    expect(tries).toBeGreaterThan(20);
    expect(tries).toBeLessThan(80);
    expect(refusals()).toHaveLength(1);
    await node.close();
    expect(armed.size).toBe(0);
  });
});

// Reading and writing keys needs no answer about the stream: only the key-value side has to be up.
describe('a stream nobody can ask about, once the bucket has been seen', () => {
  const TRUST = 5 * MINUTE;
  /** A node in use, and `STREAM.INFO` answered by `info` from here on. */
  const inUse = async (world: BucketRig, options: Partial<NatsTransportOptions> = {}) => {
    // An operator's limit: enough for what the framework keeps, and not for every key.
    await world.stream(oldConfig({ max_age: 2 * DAY * NS }));
    const node = world.bus(options);
    await node.shared.put('room', 'ada', 'here', HOUR);
    await world.wait(MINUTE);
    return node;
  };
  const refuseInfo = ({ hook }: BucketRig, info: () => ReturnType<OnAsk>): void => {
    hook.onAsk = (call) => (call === 'INFO' ? info() : undefined);
  };
  const denied = (): never => {
    throw new TransportForbiddenError({ transport: 'nats', reason: 'Permissions Violation' });
  };

  test.each([
    ['is busy', busy],
    ['is forbidden', denied],
  ])('one that %s costs no write and no read, for as long as it lasts', async (_, info) => {
    const world = rig();
    const node = await inUse(world);
    refuseInfo(world, info);
    world.asked.length = 0;
    for (let minute = 0; minute < 60; minute += 1) {
      await world.wait(MINUTE);
      await node.shared.put('room', `m${minute}`, 'here', 2 * MINUTE);
      expect(await node.shared.touch('room', `m${minute}`, 2 * MINUTE)).toBe(true);
      expect(await membersOf(node)).toContain(`m${minute}`);
    }
    // Asked again at growing delays: not once per write, and not once and for all.
    expect(world.asked.length).toBeGreaterThan(8);
    expect(world.asked.length).toBeLessThan(40);
  });

  test('one that never answers holds nobody up', async () => {
    const world = rig();
    const node = await inUse(world);
    refuseInfo(world, () => new Promise<never>(() => undefined));
    await world.wait(TRUST);
    world.asked.length = 0;
    let written = 0;
    for (let n = 0; n < 3; n += 1) {
      void node.shared.put('room', `m${n}`, 'here', MINUTE).then(() => {
        written += 1;
      });
      await turns(50);
    }
    expect(written).toBe(3);
    expect(world.asked).toEqual(['INFO']);
  });

  test.each(['dial', 'first-use'] as const)(
    'nor does one that is still away when the connection comes back (%s)',
    async (presenceBucket) => {
      const world = rig();
      const node = await inUse(world, { presenceBucket });
      refuseInfo(world, busy);
      world.broker.drop();
      world.broker.restore();
      await turns(50);
      for (const member of ['bob', 'cyd']) await node.shared.put('room', member, 'here', HOUR);
      expect((await membersOf(node)).toSorted()).toEqual(['ada', 'bob', 'cyd']);
    },
  );

  test('a key put for longer meanwhile is written, and the limit raised for it once it can be', async () => {
    const world = rig();
    const node = await inUse(world);
    refuseInfo(world, busy);
    await node.shared.put('room', 'bob', 'here', 10 * DAY);
    expect(await membersOf(node)).toContain('bob');
    expect(world.limitMs()).toBe(2 * DAY);

    world.hook.onAsk = () => undefined;
    await world.wait(MINUTE);
    expect(world.limitMs()).toBeGreaterThan(10 * DAY);
  });

  test('a bucket never seen is still refused: there is nothing to go by', async () => {
    const world = rig();
    refuseInfo(world, busy);
    await expect(world.bus().connect()).rejects.toThrow('could not read stream');
  });

  test('a bucket gone from the server that came back is made before a key is written', async () => {
    const world = rig();
    const node = await inUse(world);
    world.broker.drop();
    world.broker.forget();
    world.broker.restore();
    await node.shared.put('room', 'bob', 'here', HOUR);
    expect(await membersOf(node)).toEqual(['bob']);
  });
});

// Questions about the stream cross: a look goes out beside the writes, and one of them may ask for more.
describe('an answer that a later question overtook', () => {
  /**
   * A node whose own look at a two-day bucket is on its way, asked for what the framework keeps: a day.
   * `answer` lets the server have it.
   */
  const looking = async () => {
    const world = rig();
    await world.stream(oldConfig({ max_age: 2 * DAY * NS }));
    const node = world.bus();
    await node.shared.put('room', 'ada', 'here', HOUR);
    await world.wait(5 * MINUTE);
    const gate = Promise.withResolvers<NatsMessage | undefined>();
    let looks = 1;
    world.hook.onAsk = async (call) => {
      if (call === 'UPDATE') return busy();
      return looks-- > 0 ? await gate.promise : undefined;
    };
    await node.shared.put('room', 'ada', 'here', HOUR);
    return { world, node, answer: gate.resolve };
  };
  const recovered = async ({ hook, wait, limitMs }: BucketRig): Promise<number> => {
    hook.onAsk = () => undefined;
    await wait(30_000);
    return limitMs();
  };

  test('does not call off the raise a longer key is owed', async () => {
    const { world, node, answer } = await looking();
    await node.shared.put('room', 'bob', 'here', 10 * DAY);
    answer(undefined);
    await turns(50);
    expect(world.limitMs()).toBe(2 * DAY);

    expect(await recovered(world)).toBeGreaterThan(10 * DAY);
  });

  test('nor does one that never comes keep the raise from being asked again', async () => {
    const { world, node } = await looking();
    await node.shared.put('room', 'bob', 'here', 10 * DAY);

    expect(await recovered(world)).toBeGreaterThan(10 * DAY);
  });

  test('and one that failed asks nothing more of a limit raised since', async () => {
    const { world, node, answer } = await looking();
    world.hook.onAsk = () => undefined;
    await node.shared.put('room', 'bob', 'here', 10 * DAY);
    answer(busy());
    await turns(50);
    expect(world.limitMs()).toBeGreaterThan(10 * DAY);
    expect(world.armed.size).toBe(0);
  });

  test('and one that was refused neither warns of a limit raised since nor asks for it', async () => {
    const world = rig();
    await world.stream(oldConfig({ max_age: 2 * DAY * NS }));
    const node = world.bus();
    await node.shared.put('room', 'ada', 'here', HOUR);
    await world.stream(oldConfig({ max_age: HOUR * NS }), 'UPDATE');
    await world.wait(5 * MINUTE);
    const gate = Promise.withResolvers<NatsMessage>();
    let raises = 1;
    world.hook.onAsk = (call) => (call === 'UPDATE' && raises-- > 0 ? gate.promise : undefined);
    await node.shared.put('room', 'ada', 'here', HOUR);
    await turns(50);
    expect(raises).toBe(0);

    await node.shared.put('room', 'bob', 'here', 10 * DAY);
    gate.resolve(busy());
    await turns(50);
    expect(world.limitMs()).toBeGreaterThan(10 * DAY);
    expect(refusals()).toEqual([]);
    expect(world.armed.size).toBe(0);
  });

  test('nor does one take the place of what a reconnect found', async () => {
    const world = rig();
    await world.stream(oldConfig({ max_age: 2 * DAY * NS }));
    const node = world.bus();
    await node.shared.put('room', 'ada', 'here', HOUR);
    await world.stream(oldConfig({ max_age: HOUR * NS }), 'UPDATE');
    await world.wait(5 * MINUTE);
    const gate = Promise.withResolvers<NatsMessage>();
    world.hook.onAsk = (call) => (call === 'UPDATE' ? gate.promise : undefined);
    await node.shared.put('room', 'ada', 'here', HOUR);
    await turns(50);
    await world.stream(oldConfig({ max_age: 2 * DAY * NS }), 'UPDATE');
    world.broker.drop();
    world.broker.restore();
    await turns(50);
    gate.resolve(busy());
    await turns(50);
    world.hook.onAsk = () => undefined;

    await node.shared.put('room', 'bob', 'here', 10 * DAY);
    expect(world.limitMs()).toBeGreaterThan(10 * DAY);
  });

  test('nor is one for a day enough for a ten-day key written while it was asked', async () => {
    const world = rig();
    await world.stream(oldConfig({ max_age: 2 * DAY * NS }));
    const node = world.bus();
    await node.shared.put('room', 'ada', 'here', HOUR);
    // Nobody answers a node that is back, so keys are written as they come, and the question is owed.
    world.hook.onAsk = () => busy();
    world.broker.drop();
    world.broker.restore();
    await turns(50);
    const gate = Promise.withResolvers<void>();
    world.hook.onAsk = async () => {
      await gate.promise;
      return undefined;
    };
    await world.wait(30_000);
    await node.shared.put('room', 'bob', 'here', 10 * DAY);
    gate.resolve();
    await turns(50);

    expect(await recovered(world)).toBeGreaterThan(10 * DAY);
  });
});

describe('a server that will not raise it', () => {
  test('costs no boot and no write: said once, with the command, and never asked again', async () => {
    const { broker, asked, hook, bus, stream } = rig();
    await stream(oldConfig());
    hook.onAsk = (call) => {
      if (call !== 'UPDATE') return undefined;
      throw new TransportForbiddenError({ transport: 'nats', reason: 'Permissions Violation' });
    };
    const node = bus();
    await node.connect();
    await node.shared.put('room', 'ada', 'here', 6 * HOUR);
    broker.drop();
    broker.restore();
    await node.shared.put('room', 'bob', 'here', 6 * HOUR);

    expect((await membersOf(node)).toSorted()).toEqual(['ada', 'bob']);
    expect(asked.filter((call) => call === 'UPDATE')).toHaveLength(1);
    expect(refusals()).toHaveLength(1);
    const [{ cause, fix } = {}] = refusals();
    expect(cause).toContain('ends every key after 60 s');
    expect(cause).toContain('may not');
    expect(fix).toStartWith(`nats request '$JS.API.STREAM.UPDATE.${STREAM}' "$(nats stream info`);
    expect(fix).toContain('.max_age = 3153600001000000000');
  });

  test('is not one that dropped the connection under the question: it is asked again', async () => {
    const { broker, asked, hook, bus, stream } = rig();
    const node = bus();
    await node.connect();
    broker.forget();
    await stream(oldConfig());
    let drops = 1;
    hook.onAsk = (call) => {
      if (call === 'UPDATE' && drops-- > 0) broker.drop();
      return undefined;
    };
    broker.drop();
    broker.restore();
    await Bun.sleep(0);
    broker.restore();
    await node.shared.put('room', 'ada', 'here', 6 * HOUR);

    expect(asked.filter((call) => call === 'UPDATE')).toHaveLength(2);
    expect(refusals()).toEqual([]);
    expect(Number(broker.streamConfig(STREAM)?.['max_age'])).toBeGreaterThan(DAY * NS);
  });

  // As a real server has it: `Infinity` is refused with the write, and 285,000 years are taken.
  test.each([Number.POSITIVE_INFINITY, Number.NaN])(
    'a write whose TTL no server takes is refused, and raises nothing: %d',
    async (ttlMs) => {
      const { asked, bus } = rig();
      const node = bus();
      await node.connect();
      asked.length = 0;
      await expect(node.shared.put('room', 'ada', 'here', ttlMs)).rejects.toThrow(
        'invalid per-message TTL',
      );
      expect(await membersOf(node)).toEqual([]);
      expect(asked).toEqual([]);
    },
  );

  test('one longer than any limit has room for is written, and raises nothing', async () => {
    const { asked, bus } = rig();
    const node = bus();
    await node.connect();
    asked.length = 0;
    await node.shared.put('room', 'ada', 'here', Number.MAX_SAFE_INTEGER);
    expect(await membersOf(node)).toEqual(['ada']);
    expect(asked).toEqual([]);
  });
});
