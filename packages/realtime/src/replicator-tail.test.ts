// A change lost on the bus with nothing published after it. The slot was confirmed past it, the
// producer read "published", and a hole in a sequence shows on the NEXT message: on a quiet app
// every live window kept the rows from before it, for as long as nobody wrote.

import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { TransportUnavailableError } from './errors';
import { InProcessTransport, type Transport } from './fanout';
import { parseResync } from './replication-resync';
import { CHANGE_SUBJECT_ALL } from './replicator';
import { parseEnvelope, SeqGapDetector } from './replicator-envelope';
import { parseHandover } from './replicator-handover';
import { change, gatedFeed, rig, turns } from './replicator-rig-fixture';
import { encodeTail, parseTail, TAIL_SUBJECT, type Tail } from './replicator-tail';

/** A bus whose connection a test drops: what is published meanwhile is taken, and gone. */
const droppable = () => {
  const bus = new InProcessTransport();
  const listeners = new Set<() => void>();
  let silent = false;
  const transport: Transport = {
    name: 'droppable',
    shared: bus.shared,
    subscribe: (subject, handler) => bus.subscribe(subject, handler),
    publish: (subject, payload) => (silent ? Promise.resolve() : bus.publish(subject, payload)),
    onReconnect: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close: () => bus.close(),
  };
  return {
    transport,
    bus,
    listeners,
    drop: () => {
      silent = true;
    },
    restore: () => {
      silent = false;
      for (const listener of [...listeners]) listener();
    },
  };
};

/** What a sync node makes of the bus: the changes it read, and how often it re-read everything. */
const nodeOn = async (bus: Transport) => {
  const gaps = new SeqGapDetector();
  const seen: string[] = [];
  const tails: Tail[] = [];
  let repairs = 0;
  await bus.subscribe(CHANGE_SUBJECT_ALL, (payload) => {
    const tail = parseTail(payload);
    if (tail !== null) {
      tails.push(tail);
      if (gaps.heard(tail)) repairs += 1;
      return;
    }
    const handover = parseHandover(payload);
    if (handover !== null) {
      if (gaps.handOver(handover)) repairs += 1;
      return;
    }
    const envelope = parseEnvelope(payload);
    if (envelope === null) return;
    seen.push(String(envelope.change.after?.['id']));
    if (gaps.observe(envelope)) repairs += 1;
  });
  return { seen, tails, repairs: () => repairs };
};

let error: Mock<typeof logger.error>;
beforeEach(() => {
  error = spyOn(logger, 'error').mockImplementation(() => undefined);
});
afterEach(() => error.mockRestore());

describe('the tail on the wire', () => {
  test('round-trips, and every other reader of the subject drops it', () => {
    const said = { through: 'b', from: 'a', carries: 'c', beat: true };
    const tail: Tail = { producer: 'r1', sent: 2, ...said };
    expect(parseTail(encodeTail(tail))).toEqual(tail);
    const publisher: Tail = { producer: 'w1', sent: 0, source: 'publisher' };
    expect(parseTail(encodeTail(publisher))).toEqual(publisher);
    // A node that predates it: no table, no lsn, no goodbye, no resync.
    expect(parseEnvelope(encodeTail(tail))).toBeNull();
    expect(parseHandover(encodeTail(tail))).toBeNull();
    expect(parseResync(encodeTail(tail))).toBeNull();
    // Under every node's subscription, on a token no table can spell.
    expect(TAIL_SUBJECT.startsWith(CHANGE_SUBJECT_ALL.slice(0, -1))).toBe(true);
    expect(/^[a-z_][a-z0-9_]*$/.test(TAIL_SUBJECT.split('.')[2] ?? '')).toBe(false);
  });

  test('a count that is not one is no tail', () => {
    for (const sent of ['-1', '1.5', '"2"', 'null']) {
      expect(parseTail(`{"tail":1,"producer":"r1","sent":${sent}}`)).toBeNull();
    }
    expect(parseTail('{"tail":1,"sent":2}')).toBeNull();
    expect(parseTail('{"tail":2,"producer":"r1","sent":2}')).toBeNull();
    expect(parseTail('{"tail":1,"producer":')).toBeNull();
  });
});

describe('a replicator whose own bus connection dies', () => {
  test('the change it published meanwhile is repaired when it is back, with no later write', async () => {
    const wire = droppable();
    const node = await nodeOn(wire.bus);
    const { replicator, feed } = rig(wire.transport);
    await replicator.start();
    await feed.deliver(change(1));

    wire.drop();
    await feed.deliver(change(2));
    // Taken and counted: nothing on this side can tell it from a change that arrived.
    expect(replicator.stats().published).toBe(2);
    expect(node.seen).toEqual(['p1']);
    expect(node.repairs()).toBe(0);

    wire.restore();
    await turns();
    expect(node.repairs()).toBe(1);
    // Said again with nothing lost since: a node that has everything re-reads nothing.
    wire.restore();
    await turns();
    expect(node.repairs()).toBe(1);

    await replicator.stop();
    expect(wire.listeners.size).toBe(0);
  });

  test('a node whose own connection came back first still learns of it, whatever is published next', async () => {
    const wire = droppable();
    const node = await nodeOn(wire.bus);
    const { replicator, feed } = rig(wire.transport);
    await replicator.start();
    await feed.deliver(change(1));
    wire.drop();
    await feed.deliver(change(2));
    // Change 3 goes out on the new connection before the recovery is announced.
    const { listeners } = wire;
    const announce = [...listeners];
    listeners.clear();
    wire.restore();
    await feed.deliver(change(3));
    expect(node.repairs()).toBe(1);
    for (const listener of announce) listener();
    await turns();
    expect(node.repairs()).toBe(1);
    await replicator.stop();
  });

  test('a loss with NO reconnect — inside the bus — is repaired at the next confirm of the slot', async () => {
    const wire = droppable();
    const node = await nodeOn(wire.bus);
    const { replicator, feed } = rig(wire.transport);
    await replicator.start();
    await feed.deliver(change(1));
    wire.drop();
    await feed.deliver(change(2));
    wire.listeners.clear();
    wire.restore();

    feed.handlers?.onConfirm?.();
    await turns();
    expect(node.repairs()).toBe(1);
    feed.handlers?.onConfirm?.();
    await turns();
    expect(node.repairs()).toBe(1);
    await replicator.stop();
  });

  test('a run that is over says nothing, and neither does a stopped replicator', async () => {
    const wire = droppable();
    const node = await nodeOn(wire.bus);
    const { replicator, feed } = rig(wire.transport);
    await replicator.start();
    await feed.deliver(change(1));
    const { onConfirm } = feed.handlers ?? {};
    feed.end('walsender gone');
    onConfirm?.();
    wire.restore();
    await turns();
    expect(node.tails).toEqual([]);
    await replicator.stop();
  });

  test('a bus that refuses the tail costs nothing: no throw, no line, the run goes on', async () => {
    const wire = droppable();
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { replicator, feed } = rig(wire.transport);
    await replicator.start();
    const away = new TransportUnavailableError({ transport: 'nats', reason: 'reconnecting' });
    const publish = spyOn(wire.transport, 'publish').mockImplementation(() => Promise.reject(away));
    feed.handlers?.onConfirm?.();
    await turns();
    expect(warn).not.toHaveBeenCalled();
    publish.mockRestore();
    await feed.deliver(change(1));
    expect(replicator.running).toBe(true);
    await replicator.stop();
    warn.mockRestore();
  });
});

describe('a run that died with the bus, and the one after it', () => {
  /** A feed that resumes at `at`, as the slot's confirmed position answers. */
  const resuming = (at: string) => {
    const feed = gatedFeed();
    const start = feed.start;
    feed.start = async (options) => {
      await start(options);
      options.onResume?.(at);
    };
    return feed;
  };

  test('the new run says where it resumed at once: a lost tail is repaired with no later write', () => {
    const gaps = new SeqGapDetector();
    const { lsn } = change(1);
    gaps.observe({ change: change(1), seq: 1, producer: 'r1' });
    // The slot was confirmed past change 2, which this node never read.
    const start: Tail = { producer: 'r2', sent: 0, from: change(2).lsn, through: change(2).lsn };
    expect(gaps.heard(start)).toBe(true);
    expect(gaps.heard(start)).toBe(false);
    // One that resumes where this node got to is no gap: a deploy re-reads nothing.
    expect(gaps.heard({ producer: 'r3', sent: 0, from: lsn })).toBe(false);
  });

  test('its first change is still counted from 1: a lost first change is a hole', () => {
    const gaps = new SeqGapDetector();
    gaps.observe({ change: change(1), seq: 1, producer: 'r1' });
    expect(gaps.heard({ producer: 'r2', sent: 0, from: change(1).lsn })).toBe(false);
    expect(gaps.observe({ change: change(3), seq: 2, producer: 'r2' })).toBe(true);
  });

  test('the replicator says it as it starts, before any change', async () => {
    const wire = droppable();
    const node = await nodeOn(wire.bus);
    const { lock, timers } = rig(wire.transport);
    const { changeFeedReplicator } = await import('./replicator');
    const at = change(7).lsn;
    const replicator = changeFeedReplicator({
      feed: resuming(at),
      lock,
      transport: wire.transport,
      schedule: timers.schedule,
    });
    await replicator.start();
    await turns();
    expect(node.tails).toEqual([expect.objectContaining({ sent: 0, from: at })]);
    await replicator.stop();
  });
});

describe('what a node takes from a tail it cannot place', () => {
  test('a beat from a run it never read is where it starts counting; a reconnect re-reads', () => {
    const beat = new SeqGapDetector();
    expect(beat.heard({ producer: 'r1', sent: 40, beat: true })).toBe(false);
    expect(beat.observe({ change: change(1), seq: 42, producer: 'r1' })).toBe(true);

    const reconnected = new SeqGapDetector();
    expect(reconnected.heard({ producer: 'r1', sent: 40 })).toBe(true);
    expect(reconnected.heard({ producer: 'r1', sent: 40 })).toBe(false);
  });

  test('a new timeline, below the old one, is not read as already seen', () => {
    const gaps = new SeqGapDetector();
    gaps.observe({ change: change(0x900), seq: 1, producer: 'r1' });
    // The resync that said so was itself lost; the first change of the new slot shows the gap.
    expect(gaps.observe({ change: change(0x10), seq: 1, producer: 'r2' })).toBe(true);
    // A run resuming above what was read on THIS timeline has a tail to repair.
    expect(gaps.heard({ producer: 'r3', sent: 0, from: change(0x20).lsn })).toBe(true);
  });

  test('a restart counts from its producer, and only from it', () => {
    const gaps = new SeqGapDetector();
    gaps.observe({ change: change(1), seq: 9, producer: 'r1' });
    gaps.restart('r2');
    expect(gaps.observe({ change: change(1), seq: 1, producer: 'r2' })).toBe(false);
    gaps.restart('r3');
    expect(gaps.observe({ change: change(1), seq: 2, producer: 'r3' })).toBe(true);
  });

  test("a publisher's tail counts its own stream, beside any replicator run", () => {
    const gaps = new SeqGapDetector();
    const from = (producer: string, sent: number): Tail => ({
      producer,
      sent,
      source: 'publisher',
    });
    gaps.observe({ change: change(1), seq: 1, producer: 'w1', source: 'publisher' });
    expect(gaps.heard(from('w1', 1))).toBe(false);
    expect(gaps.heard(from('w1', 3))).toBe(true);
    expect(gaps.heard(from('w2', 0))).toBe(false);
    // It is no replicator run: the first of those is still a first one.
    expect(gaps.observe({ change: change(1), seq: 1, producer: 'r1' })).toBe(false);
  });
});
