// An events-only channel names no catch-up read: without `records` nothing is replayed, so the read
// never runs. `channelRef('feed', { params })` declares it; a gap on it restarts the cursor with no
// read; a server half that adds `records` to a ref with no read is refused where it is written.

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { clearRegistry, entity, uuid } from '@ultimat3/entity';
import { RingChangeBuffer } from './change-buffer';
import { ChannelHub } from './channel';
import { channel } from './channel-decl';
import {
  captureChannelPosition,
  installChannelTransport,
  publishChannelEvent,
} from './channel-publish';
import { catchUpReadOf, channelRef } from './channel-ref';
import { clearChannels } from './channel-registry';
import { ChannelBook } from './client-channels';
import { TransportUnavailableError } from './errors';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { OPEN_POLICY } from './policy-fake-fixture';
import { PresenceRegistry } from './presence';
import { RecordStore } from './record-store';
import { SocketRegistry, SyncSocket, type WsLike } from './socket';
import type { AttachedPort } from './socket-port';
import { PortRouter } from './socket-routes';
import { frameRouter } from './sync-frames';
import { decode, type Frame, PROTOCOL_VERSION } from './sync-protocol';

const rows = entity('events_only_rows', { columns: { id: uuid().primaryKey(), orgId: uuid() } });

for (const mode of ['stale', 'current', 'dropped', 'refused'] as const) {
  test(`a ${mode} comparison survives roster backpressure`, async () => {
    const feed = channel(channelRef(`buffered-${mode}`, { params: [] }), {
      policy: OPEN_POLICY,
      events: true,
    });
    const transport = new InProcessTransport();
    const uninstall = installChannelTransport(transport);
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets, channels: [feed] });
    const presence = new PresenceRegistry({ transport });
    const sent: Array<Extract<Frame, { type: 'subscribe' }>> = [];
    const port: AttachedPort = {
      id: 1,
      open: true,
      asked: true,
      unanswered: false,
      lastSeen: 0,
      pinged: false,
      topics: new Set(),
      lives: new Map(),
      port: { postMessage: () => undefined, onmessage: null },
    };
    const router = new PortRouter({
      send: (frame) => {
        if (frame.type === 'subscribe') sent.push(frame);
      },
      post: (_port, message) => {
        if (message.t !== 'frame') return;
        const frame = decode(message.data);
        if (frame.type === 'replay-gap') book.gap(frame);
        if (frame.type === 'events') book.event(frame);
      },
      port: () => port,
      ports: () => [port],
    });
    const book = new ChannelBook({
      store: new RecordStore(),
      connected: () => true,
      send: (frame) => router.subscribe(port, frame),
      catchUp: async () => undefined,
      report: () => undefined,
    });
    let buffered = 1_000_000;
    let gaps = 0;
    const delivered: Frame[] = [];
    const socket = new SyncSocket({
      ws: {
        send: (data) => {
          const frame = decode(data);
          delivered.push(frame);
          if (frame.type !== 'events' && frame.type !== 'replay-gap') {
            return expect.unreachable('not a channel reply');
          }
          router.route(frame, data);
          return data.length;
        },
        close: () => undefined,
        subscribe: () => undefined,
        unsubscribe: () => undefined,
        getBufferedAmount: () => buffered,
      },
      clientBuildId: 'b',
      serverBuildId: 'b',
      actor: null,
      maxBufferedBytes: 100,
    });
    sockets.add(socket);
    const route = frameRouter({
      hub,
      presence,
      buildId: 'b',
      registry: new LiveQueryRegistry({ source: new RingChangeBuffer() }),
    });
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const roster = presence.roster.bind(presence);
    const spy = spyOn(presence, 'roster').mockImplementationOnce(async (name) => {
      entered.resolve();
      await proceed.promise;
      return roster(name);
    });
    try {
      const position = await captureChannelPosition(feed, {});
      if (mode !== 'current') await publishChannelEvent(feed, {}, { changed: true });
      const held = book.hold(
        feed,
        {},
        {
          position,
          onGap: () => {
            gaps += 1;
          },
        },
      );
      if (mode === 'refused') {
        const failure = new TransportUnavailableError({
          transport: transport.name,
          reason: 'comparison unavailable',
        });
        const refusal = spyOn(transport.retained, 'entries').mockRejectedValueOnce(failure);
        try {
          await expect(
            route(socket, sent.at(-1) ?? expect.unreachable('no comparison')),
          ).rejects.toBe(failure);
          book.refused(sent.at(-1)?.sid ?? '', failure);
        } finally {
          refusal.mockRestore();
        }
        router.announce();
      }
      const joining = route(socket, sent.at(-1) ?? expect.unreachable('no comparison'));
      await entered.promise;
      expect(delivered).toEqual([]);
      if (mode === 'stale') expect(socket.droppedFrames).toBe(1);
      if (mode !== 'dropped') buffered = 0;
      proceed.resolve();
      await joining;
      if (mode === 'dropped') {
        expect(delivered).toEqual([]);
        expect(held.state()).toBe('joining');
        expect(gaps).toBe(0);
        buffered = 0;
        router.announce();
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        await route(socket, sent[1] ?? expect.unreachable('no retry'));
      }
      if (mode === 'stale' || mode === 'current') {
        expect(delivered.map((frame) => frame.type)).toEqual(['events']);
      }
      expect({ gaps, state: held.state() }).toEqual(
        mode === 'current' ? { gaps: 0, state: 'live' } : { gaps: 1, state: 'catching-up' },
      );
      const add = sent.at(-1) ?? expect.unreachable('no comparison');
      expect(delivered.at(-1)).toMatchObject({
        type: 'events',
        eventPosition: position,
        comparisonSid: add.sid,
        comparisonVerdict: mode === 'current' ? 'unchanged' : 'changed',
      });
      await route(socket, { ...add, op: 'drop' });
      expect(socket.topics.has(feed.topic({}))).toBe(true);
      await route(socket, {
        ...add,
        op: 'drop',
        sid: `channel:${feed.name}`,
        target: { kind: 'channel', channel: feed.name, params: {} },
      });
      expect(socket.topics.size).toBe(0);
      held.release();
    } finally {
      proceed.resolve();
      spy.mockRestore();
      uninstall();
      await hub.close();
      await transport.close();
    }
  });
}

test('page captures detect subscriber-free changes, last-member drops, and bridge-opening changes', async () => {
  const feed = channel(channelRef('page-position', { params: ['orgId'] }), {
    policy: OPEN_POLICY,
    events: true,
  });
  const params = { orgId: 'o1' };
  const transport = new InProcessTransport();
  const release = installChannelTransport(transport);
  const sockets = new SocketRegistry();
  const hub = new ChannelHub({ transport, sockets, channels: [feed] });
  const frames: Frame[] = [];
  const ws: WsLike = {
    send: (data) => {
      frames.push(decode(data));
      return data.length;
    },
    close: () => undefined,
    subscribe: () => undefined,
    unsubscribe: () => undefined,
    getBufferedAmount: () => 0,
  };
  const socket = new SyncSocket({ ws, clientBuildId: 'b', serverBuildId: 'b', actor: null });
  sockets.add(socket);
  const join = (eventPosition: string) =>
    hub.subscribeChannel(socket, { kind: 'channel', channel: feed.name, params, eventPosition });
  const gaps = () => frames.filter((frame) => frame.type === 'replay-gap');
  try {
    const initial = await captureChannelPosition(feed, params);
    await join(initial);
    expect(gaps()).toEqual([]);
    hub.unsubscribe(socket, feed.topic(params));
    await transport.retained.drop(`channel-position:${feed.topic(params)}`, 'position');
    await join(initial);
    expect(gaps()).toHaveLength(1);
    hub.unsubscribe(socket, feed.topic(params));
    for (let round = 0; round < 2; round += 1) {
      const position = await captureChannelPosition(feed, params);
      await publishChannelEvent(feed, params, { changed: round });
      frames.length = 0;
      await join(position);
      expect(gaps()).toHaveLength(1);
      expect(gaps()[0]).toHaveProperty('eventPosition');
      hub.unsubscribe(socket, feed.topic(params));
    }
    const position = await captureChannelPosition(feed, params);
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const subscribe = transport.subscribe.bind(transport);
    const spy = spyOn(transport, 'subscribe').mockImplementation(async (...args) => {
      entered.resolve();
      await proceed.promise;
      return subscribe(...args);
    });
    try {
      frames.length = 0;
      const joining = join(position);
      await entered.promise;
      await publishChannelEvent(feed, params, { changed: 'during-open' });
      proceed.resolve();
      await joining;
      expect(gaps()).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  } finally {
    release();
    await hub.close();
    await transport.close();
  }
});

test('failed shared comparisons reject and release the bridge', async () => {
  const feed = channel(channelRef('failed-position', { params: [] }), {
    policy: OPEN_POLICY,
    events: true,
  });
  const transport = new InProcessTransport();
  const failure = new TypeError('shared unavailable');
  const spy = spyOn(transport.retained, 'entries').mockRejectedValue(failure);
  const sockets = new SocketRegistry();
  const hub = new ChannelHub({ transport, sockets, channels: [feed] });
  const socket = new SyncSocket({
    ws: {
      send: (data) => data.length,
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => 0,
    },
    clientBuildId: 'b',
    serverBuildId: 'b',
    actor: null,
  });
  sockets.add(socket);
  try {
    await expect(
      hub.subscribeChannel(socket, {
        kind: 'channel',
        channel: feed.name,
        params: {},
        eventPosition: 'before',
      }),
    ).rejects.toBe(failure);
    expect(socket.topics.size).toBe(0);
    expect(hub.topicCount).toBe(0);
    spy.mockRestore();
    await hub.subscribeChannel(socket, { kind: 'channel', channel: feed.name, params: {} });
    const again = spyOn(transport.retained, 'entries').mockRejectedValue(failure);
    try {
      await expect(
        hub.subscribeChannel(socket, {
          kind: 'channel',
          channel: feed.name,
          params: {},
          eventPosition: 'old-tab',
        }),
      ).rejects.toBe(failure);
      expect(socket.topics.size).toBe(1);
      expect(hub.topicCount).toBe(1);
    } finally {
      again.mockRestore();
    }
  } finally {
    spy.mockRestore();
    await hub.close();
    await transport.close();
  }
});

test('denied joins never read or leak the shared position', async () => {
  const denied = channel(channelRef('denied-position', { params: [] }), {
    events: true,
    policy: {
      ...OPEN_POLICY,
      run: () => ({ allowed: false, reason: 'denied', code: 'X_FORBIDDEN' }),
    },
  });
  const transport = new InProcessTransport();
  const spy = spyOn(transport.retained, 'entries');
  const sockets = new SocketRegistry();
  const hub = new ChannelHub({ transport, sockets, channels: [denied] });
  const frames: string[] = [];
  const socket = new SyncSocket({
    ws: {
      send: (data) => {
        frames.push(data);
        return data.length;
      },
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => 0,
    },
    clientBuildId: 'b',
    serverBuildId: 'b',
    actor: null,
  });
  sockets.add(socket);
  try {
    await expect(
      hub.subscribeChannel(socket, {
        kind: 'channel',
        channel: denied.name,
        params: {},
        eventPosition: 'private',
      }),
    ).rejects.toMatchObject({ code: 'X_TOPIC_FORBIDDEN' });
    expect(spy).not.toHaveBeenCalled();
    expect(frames).toEqual([]);
    expect(hub.topicCount).toBe(0);
  } finally {
    spy.mockRestore();
    await hub.close();
    await transport.close();
  }
});

afterAll(() => {
  clearChannels();
  clearRegistry();
});

describe('an events-only channel ref', () => {
  test('mixed record channels cannot capture an event-only position', async () => {
    const mixed = channel(channelRef('mixed-position', { params: [], catchUp: { name: 'rows' } }), {
      policy: OPEN_POLICY,
      records: [rows],
      events: true,
    });
    await expect(captureChannelPosition(mixed, {})).rejects.toMatchObject({
      code: 'X_CHANNEL_DECLARATION_INVALID',
    });
  });
  test('declares with params alone, and answers no catch-up name', () => {
    const feed = channelRef('typing-feed', { params: ['orgId'] });
    expect(feed.catchUp).toBe('');
    expect(String(feed.topic({ orgId: 'o1' }))).toBe('typing-feed.o1');
    const declared = channel(feed, { policy: OPEN_POLICY, events: true });
    expect(declared.events).toBe(true);
  });

  test('a gap on it reads nothing and goes live', async () => {
    const feed = channelRef('typing-gap', { params: ['orgId'] });
    const reads: string[] = [];
    const book = new ChannelBook({
      store: new RecordStore(),
      send: () => undefined,
      connected: () => true,
      catchUp: async (name) => {
        reads.push(name);
        return undefined;
      },
      report: () => undefined,
    });
    const membership = book.hold(feed, { orgId: 'o1' });
    // A cursor to restart: one frame seats it at seq 7 of epoch e1.
    book.records({
      type: 'records',
      v: PROTOCOL_VERSION,
      channel: 'typing-gap.o1',
      seq: 7,
      epoch: 'e1',
    });
    expect(book.since('typing-gap.o1')).toEqual({ epoch: 'e1', seq: 7 });
    book.gap({ type: 'replay-gap', v: PROTOCOL_VERSION, channel: 'typing-gap.o1', epoch: 'e2' });
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
    expect(reads).toEqual([]);
    expect(book.since('typing-gap.o1')).toBeUndefined();
    expect(membership.state()).toBe('live');
  });

  test('records on a ref with no catch-up read are refused at declaration', () => {
    const feed = channelRef('typing-records', { params: ['orgId'] });
    let caught: unknown;
    try {
      channel(feed, { policy: OPEN_POLICY, records: [rows] });
    } catch (error) {
      caught = error;
    }
    expect(isUltimateError(caught) ? caught.code : String(caught)).toBe(
      'X_CHANNEL_DECLARATION_INVALID',
    );
    expect(isUltimateError(caught) ? caught.cause : '').toContain('names no catchUp read');
    // Pasteable TypeScript: the declaration with `catchUp` in it, the note a `//` comment.
    const fix = isUltimateError(caught) ? caught.fix : '';
    expect(fix.startsWith("channelRef('typing-records', { params: [")).toBe(true);
    expect(fix).toContain('catchUp: rowsQuery }) // ');
    expect(fix).not.toContain('#');
  });
});

test('a catch-up query not yet named (stamped at boot) still carries records, and reads its name', () => {
  const read = { name: '' };
  const feed = channelRef('typing-unnamed', { params: ['orgId'], catchUp: read });
  const declared = channel(feed, { policy: OPEN_POLICY, records: [rows] });
  expect(declared.records).toHaveLength(1);
  expect(catchUpReadOf(feed)).toBe(read);
  // Boot stamps the name after the declaration: both halves read it then, never the empty one.
  read.name = 'typingUnnamedRows';
  expect(feed.catchUp).toBe('typingUnnamedRows');
  expect(declared.catchUp).toBe('typingUnnamedRows');
});
