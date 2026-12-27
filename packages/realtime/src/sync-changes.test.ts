// The node's other subscription: the change bus. It is the one call site that fires the live
// registry with nothing awaiting it, so what is proven here is the wiring — a published change
// reaches `deliver` — and the failure, which nobody is awaiting and therefore nobody would see.

import { describe, expect, spyOn, test } from 'bun:test';
import { frozenClock, logger } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import type { ChangeEvent } from './changefeed';
import { formatLsn } from './changefeed';
import { ChannelHub } from './channel';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { CHANGE_SUBJECT_PREFIX } from './replicator';
import { SocketRegistry, SyncSocket } from './socket';
import { type SyncNode, syncNode } from './sync-node';
import { turns } from './turns-fixture';

const BUILD_ID = 'build-1';

const change: ChangeEvent = {
  table: 'posts',
  op: 'update',
  before: null,
  after: { id: 'p1', orgId: 'o1', title: 'edited' },
  lsn: formatLsn(2),
  txid: '2',
  orgId: 'o1',
  at: 1_000,
  write: null,
};

function harness(registry: LiveQueryRegistry): {
  node: SyncNode;
  publish: (event: ChangeEvent) => Promise<void>;
} {
  const clock = frozenClock(0);
  const sockets = new SocketRegistry({ clock });
  const transport = new InProcessTransport({ clock });
  const node = syncNode({
    hub: new ChannelHub({ transport, sockets }),
    registry,
    transport,
    buildId: BUILD_ID,
    sockets,
    clock,
  });
  return {
    node,
    publish: async (event) => {
      await transport.publish(
        `${CHANGE_SUBJECT_PREFIX}.${event.table}.${event.orgId}`,
        JSON.stringify(event),
      );
      // The handler is synchronous and the fanout is not; a few turns settle an in-process bus.
      await turns(3);
    },
  };
}

/** A registry whose fanout raises — a broken matcher, a full retained window, a dead gate. */
class FailingRegistry extends LiveQueryRegistry {
  override async deliver(): Promise<number> {
    // Not an `UltimateError`: the node has to log and survive a fanout failure it cannot classify,
    // so the fixture throws something no code path could have recognised.
    throw new TypeError('fanout could not finish');
  }
}

/** A registry that only records, so the wiring can be checked without a subscription. */
class RecordingRegistry extends LiveQueryRegistry {
  readonly delivered: ChangeEvent[] = [];
  override async deliver(event: ChangeEvent): Promise<number> {
    this.delivered.push(event);
    return 0;
  }
}

describe('the change bus subscription', () => {
  test('a published change reaches the live registry', async () => {
    const registry = new RecordingRegistry({ source: new RingChangeBuffer() });
    const { node, publish } = harness(registry);
    await node.start();

    await publish(change);

    expect(registry.delivered.map((event) => event.lsn)).toEqual([formatLsn(2)]);
    await node.stop();
  });

  test('a fanout that fails is logged and reported, never left unhandled', async () => {
    const errors = spyOn(logger, 'error').mockImplementation(() => undefined);
    const { node, publish } = harness(new FailingRegistry({ source: new RingChangeBuffer() }));
    await node.start();

    // Nothing awaits this call. An unhandled rejection here is a fanout that reached nobody,
    // surfacing as a dead process — and on a runtime that only warns, as nothing at all.
    await publish(change);

    // `renderThrowable`'s form, `Name: message` — `detach` renders through it rather than through
    // `String(error)`, which raises on a null-prototype throwable from the one frame whose whole
    // job is not to throw.
    expect(errors).toHaveBeenCalledWith('live.deliver failed', {
      at: 'posts',
      error: 'TypeError: fanout could not finish',
    });
    errors.mockRestore();
    await node.stop();
  });

  test('the subscription stops with the node', async () => {
    const registry = new RecordingRegistry({ source: new RingChangeBuffer() });
    const { node, publish } = harness(registry);
    await node.start();
    await node.stop();

    await publish(change);

    expect(registry.delivered).toEqual([]);
  });

  test('a drain releases it too, because a drain is terminal whether or not stop() follows', async () => {
    const registry = new RecordingRegistry({ source: new RingChangeBuffer() });
    const { node, publish } = harness(registry);
    await node.start();
    await node.drain({ graceMs: 0 });

    await publish(change);

    // `drain()` closes the hub and evicts every socket. A subscription left behind goes on
    // pulling changes off the bus and fanning them out through a hub that is already closed.
    expect(registry.delivered).toEqual([]);
    // The listener's shutdown does both, in this order — releasing twice has to be a no-op.
    await node.stop();
    expect(registry.delivered).toEqual([]);
  });
});

// What was published before this node was on the bus is told to nobody here, and the commit of it may be
// held still when the first pages are read for.
test('a window opened as the node starts is read again a second later, and twice after that', async () => {
  const clock = frozenClock(0);
  let timers: { readonly run: () => void; readonly at: number }[] = [];
  /** `ms` go by, one timer after the other as each is due. */
  const pass = async (ms: number): Promise<void> => {
    const end = clock.monotonic() + ms;
    for (;;) {
      const [next] = timers.filter(({ at }) => at <= end).sort((a, b) => a.at - b.at);
      if (next === undefined) break;
      timers = timers.filter((held) => held !== next);
      clock.advance(Math.max(0, next.at - clock.monotonic()));
      next.run();
      await turns(3);
    }
    clock.advance(end - clock.monotonic());
    await turns(3);
  };
  const registry = new LiveQueryRegistry({
    source: new RingChangeBuffer(),
    clock,
    schedule: (run, ms) => {
      const timer = { run, at: clock.monotonic() + ms };
      timers.push(timer);
      return () => {
        timers = timers.filter((held) => held !== timer);
      };
    },
  });
  let reads = 0;
  registry.register({
    name: 'feed',
    entities: ['posts'],
    snapshot: async () => {
      reads += 1;
      return { rows: [], lsn: '' };
    },
    visible: () => true,
    matcher: () => ({ entities: ['posts'], match: () => ({ patches: [], refill: false }) }),
    commits: () => async () => Object.assign(() => true, { over: () => true }),
  });
  const { node } = harness(registry);
  await node.start();
  const ws = { send: () => 1, close: () => undefined, getBufferedAmount: () => 0 };
  const none = { subscribe: () => undefined, unsubscribe: () => undefined };
  const ids = { clientBuildId: BUILD_ID, serverBuildId: BUILD_ID, actor: null };
  const socket = new SyncSocket({ ws: { ...ws, ...none }, ...ids });
  await registry.subscribe({ socket, name: 'feed', input: {} });
  expect(reads).toBe(1);
  // In numbers, not by the name of the constant: a delay that grew to an hour is a page behind for one.
  for (const [before, due] of [1_000, 10_000, 65_000].entries()) {
    await pass(due - 1 - clock.monotonic());
    expect(reads).toBe(1 + before);
    // Owed then, and spread over the tenth of a second after it (`live-retry.ts`).
    await pass(1 + 100);
    expect(reads).toBe(2 + before);
  }
  await pass(600_000);
  expect(reads).toBe(4);
  await node.stop();
});
