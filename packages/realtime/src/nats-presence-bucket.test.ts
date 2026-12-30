// A key put on the shared set lasts as long as it was put for, on either bus. On NATS the bucket's
// own age limit used to end it after a minute: what a pod finds, and what it asks of the server. What
// it does when the server cannot or will not is `nats-presence-bucket-refused.test.ts`; the server's
// half is `nats-kv-bucket.live.test.ts`.

import { describe, expect, test } from 'bun:test';
import { topic } from './channel-decl';
import { capturePosition, comparePosition, POSITION_RETENTION_MS } from './channel-position';
import { DeviceLedger } from './device-ledger';
import { InProcessTransport, type Transport } from './fanout';
import {
  type BucketRig,
  bucketRigs,
  DAY,
  HOUR,
  MINUTE,
  membersOf,
  NS,
  oldConfig,
  STREAM,
} from './nats-bucket-rig-fixture';
import { turns } from './replicator-rig-fixture';

const { open, rig } = bucketRigs();

describe('a key lasts as long as it was put for', () => {
  test.each([6 * HOUR, DAY, 40 * DAY])('on both buses alike: %d ms', async (ttlMs) => {
    const { clock, bus, stream } = rig();
    await stream(oldConfig());
    const inProcess = new InProcessTransport({ clock });
    open.push(inProcess);
    const buses: readonly Transport[] = [bus(), inProcess];
    for (const each of buses) await each.shared.put('room', 'ada', 'here', ttlMs);

    clock.advance(ttlMs - 1);
    for (const each of buses) expect(await membersOf(each)).toEqual(['ada']);
    clock.advance(1);
    for (const each of buses) expect(await membersOf(each)).toEqual([]);
  });

  test('a channel position still answers for its page just before its day is over', async () => {
    const { clock, bus } = rig();
    const name = topic('room');
    const publisher = bus({ presenceBucket: 'first-use' });
    const position = await capturePosition(publisher, name);

    clock.advance(POSITION_RETENTION_MS - 1);

    expect(await comparePosition(bus(), name, position)).toEqual({
      verdict: 'unchanged',
      position,
    });
  });
});

describe("a dead node's device sockets", () => {
  const HEARTBEAT = 25_000;
  /** What a survivor finds of a node that died, once that one is off the roster. */
  const reapedAfterDeath = async ({ clock, bus, stream }: BucketRig) => {
    await stream(oldConfig());
    const ledger = (nodeId: string) =>
      new DeviceLedger({ transport: bus(), path: '/link', nodeId, heartbeatMs: HEARTBEAT });
    const dead = ledger('a');
    await dead.join();
    const actor = { kind: 'user', id: 'u1' } as const;
    await dead.opened({ socketId: 's1', tenant: '', deviceId: 'desk-7', actor });
    clock.advance(3 * HEARTBEAT);
    return (await ledger('b').reap()).map(({ deviceId }) => deviceId);
  };

  test('are found by a survivor: a record outlives the roster entry of its node', async () => {
    expect(await reapedAfterDeath(rig())).toEqual(['desk-7']);
  });

  test('were gone with it under the old limit, and no close was ever said', async () => {
    const world = rig();
    world.broker.fail('STREAM.UPDATE', 1_000);
    expect(await reapedAfterDeath(world)).toEqual([]);
  });
});

describe('a bucket that is there already', () => {
  test('is raised with everything else on it as it was, and its keys kept', async () => {
    const { clock, broker, bus, stream } = rig();
    await stream(oldConfig({ num_replicas: 3, max_bytes: 5_000_000, metadata: { owner: 'ops' } }));
    const earlier = bus({ presenceBucket: 'first-use' });
    await earlier.connect();
    await earlier.shared.put('room', 'ada', 'here', 6 * HOUR);
    await bus().connect();

    const { max_age: age, ...rest } = broker.streamConfig(STREAM) ?? {};
    const { max_age: _, ...before } = oldConfig({
      num_replicas: 3,
      max_bytes: 5_000_000,
      metadata: { owner: 'ops' },
    });
    expect(rest).toEqual(before);
    expect(Number(age)).toBeGreaterThan(POSITION_RETENTION_MS * NS);
    clock.advance(HOUR);
    expect(await membersOf(earlier)).toEqual(['ada']);
  });

  test.each([
    ['no age limit', 0],
    ['one longer than any key', 90 * DAY * NS],
  ])('with %s is left alone', async (_, maxAge) => {
    const { broker, asked, bus, stream } = rig();
    await stream(oldConfig({ max_age: maxAge }));
    await bus().shared.put('room', 'ada', 'here', 6 * HOUR);

    expect(asked).toEqual(['INFO']);
    expect(broker.streamConfig(STREAM)?.['max_age']).toBe(maxAge);
  });

  test('made by an older pod between the question and the create: raised, and the dial lands', async () => {
    const { broker, asked, bus, stream } = rig();
    const late = bus();
    const dialing = late.connect();
    await stream(oldConfig());
    await dialing;

    expect(late.connected).toBe(true);
    expect(asked).toContain('UPDATE');
    expect(Number(broker.streamConfig(STREAM)?.['max_age'])).toBeGreaterThan(DAY * NS);
  });
});

describe('what it costs', () => {
  test('presence and positions ask the server nothing after the dial', async () => {
    const { asked, bus } = rig();
    const node = bus();
    await node.connect();
    expect(asked).toEqual(['INFO', 'CREATE']);

    for (const ttlMs of [30_000, POSITION_RETENTION_MS]) {
      await node.shared.put('room', 'ada', 'here', ttlMs);
      await node.shared.touch('room', 'ada', ttlMs);
      await node.shared.entries('room');
    }

    expect(asked).toEqual(['INFO', 'CREATE']);
  });

  test('a burst of longer keys raises it once, and one that creeps up once per doubling', async () => {
    const { asked, bus } = rig();
    const node = bus();
    await node.connect();
    asked.length = 0;

    await Promise.all(
      Array.from({ length: 200 }, (_, n) => node.shared.put('room', `m${n}`, 'x', 30 * DAY)),
    );
    expect(asked).toEqual(['INFO', 'UPDATE', 'INFO']);

    asked.length = 0;
    for (let day = 31; day < 131; day += 1) await node.shared.put('room', 'ada', 'x', day * DAY);
    expect(asked.filter((call) => call === 'UPDATE').length).toBeLessThanOrEqual(3);
  });
});

// `STREAM.UPDATE` has no compare: whoever read the limit before a raise and writes after it puts a
// lower one back.
describe('pods that raise it at once', () => {
  /** A 10-day key put while a pod that wants 36 hours stands between its read and its write. */
  const overtaken = async ({ hook, bus }: BucketRig) => {
    const [slow, fast] = [bus(), bus()];
    await slow.connect();
    await fast.connect();
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    hook.onAsk = async (call) => {
      if (call !== 'UPDATE') return undefined;
      hook.onAsk = () => undefined;
      reached.resolve();
      await gate.promise;
      return undefined;
    };
    const slowPut = slow.shared.put('room', 'ada', 'here', 1.5 * DAY);
    await reached.promise;
    await fast.shared.put('room', 'bob', 'here', 10 * DAY);
    gate.resolve();
    await slowPut;
    return fast;
  };

  test('leave the higher limit there, though the lower one landed last', async () => {
    const world = rig();
    const fast = await overtaken(world);
    // The premise: the write of the slow one did land last.
    expect(world.limitMs()).toBeLessThan(3 * DAY);

    await world.wait(MINUTE);
    expect(world.limitMs()).toBeGreaterThan(10 * DAY);
    await world.wait(10 * DAY - 2 * MINUTE);
    expect(await membersOf(fast)).toEqual(['bob']);
  });

  test('and the look that puts it back is one, not one a minute for ever', async () => {
    const world = rig();
    await overtaken(world);
    for (let minute = 0; minute < 10; minute += 1) await world.wait(MINUTE);
    world.asked.length = 0;
    for (let minute = 0; minute < 10; minute += 1) await world.wait(MINUTE);
    expect(world.asked).toEqual([]);
    expect(world.armed.size).toBe(0);
  });

  test('a limit lowered as it was being raised is raised again before the key is put', async () => {
    const { hook, bus, stream, limitMs } = rig();
    const node = bus();
    await node.connect();
    let lowered = false;
    hook.onAsk = async (call) => {
      if (call !== 'INFO' || lowered || limitMs() < 2 * DAY) return undefined;
      lowered = true;
      await stream(oldConfig({ max_age: 2 * DAY * NS }), 'UPDATE');
      return undefined;
    };
    await node.shared.put('room', 'ada', 'here', 10 * DAY);
    expect(lowered).toBe(true);
    expect(limitMs()).toBeGreaterThan(10 * DAY);
  });

  test('a limit somebody lowers later is noticed by a node that goes on writing', async () => {
    const { bus, stream, limitMs, wait } = rig();
    const node = bus();
    await node.shared.put('room', 'ada', 'here', 10 * DAY);
    await wait(MINUTE);
    await stream(oldConfig({ max_age: DAY * NS }), 'UPDATE');

    await wait(10 * MINUTE);
    await node.shared.put('room', 'bob', 'here', MINUTE);
    await turns(50);
    expect(limitMs()).toBeGreaterThan(10 * DAY);
  });
});
