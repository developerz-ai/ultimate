// Shared tabs compare independently and release the one socket membership.
import { afterAll, expect, spyOn, test } from 'bun:test';
import { RingChangeBuffer } from './change-buffer';
import { ChannelHub } from './channel';
import { channel } from './channel-decl';
import { captureChannelPosition, installChannelTransport } from './channel-publish';
import { channelRef } from './channel-ref';
import { clearChannels } from './channel-registry';
import { ChannelBook } from './client-channels';
import { TransportUnavailableError } from './errors';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { OPEN_POLICY } from './policy-fake-fixture';
import { RecordStore } from './record-store';
import { SocketRegistry, SyncSocket } from './socket';
import type { AttachedPort } from './socket-port';
import { PortRouter } from './socket-routes';
import { frameRouter } from './sync-frames';
import { decode, type Frame } from './sync-protocol';

test.each([false, true])(
  'shared comparisons and teardown, first comparison fails: %s',
  async (fails) => {
    const feed = channel(channelRef(`shared-comparison-${fails}`, { params: [] }), {
      policy: OPEN_POLICY,
      events: true,
    });
    const transport = new InProcessTransport();
    const uninstall = installChannelTransport(transport);
    const sockets = new SocketRegistry();
    const hub = new ChannelHub({ transport, sockets, channels: [feed] });
    const sent: Frame[] = [];
    const ports: AttachedPort[] = [1, 2].map((id) => ({
      id,
      open: true,
      asked: true,
      unanswered: false,
      lastSeen: 0,
      pinged: false,
      topics: new Set(),
      lives: new Map(),
      port: { postMessage: () => undefined, onmessage: null },
    }));
    const books = new Map<number, ChannelBook>();
    const router = new PortRouter({
      send: (frame) => {
        sent.push(frame);
      },
      post: (port, message) => {
        if (message.t !== 'frame') return;
        const frame = decode(message.data);
        if (frame.type === 'events') books.get(port.id)?.event(frame);
        if (frame.type === 'replay-gap') books.get(port.id)?.gap(frame);
      },
      port: (id) => ports.find((port) => port.id === id),
      ports: () => ports,
    });
    const socket = new SyncSocket({
      clientBuildId: 'b',
      serverBuildId: 'b',
      actor: null,
      ws: {
        send: (data) => {
          const frame = decode(data);
          if (frame.type === 'events' || frame.type === 'replay-gap') router.route(frame, data);
          return data.length;
        },
        close: () => undefined,
        subscribe: () => undefined,
        unsubscribe: () => undefined,
        getBufferedAmount: () => 0,
      },
    });
    sockets.add(socket);
    const route = frameRouter({
      hub,
      registry: new LiveQueryRegistry({ source: new RingChangeBuffer() }),
      buildId: 'b',
    });
    const flush = async () => {
      for (const frame of sent.splice(0)) await route(socket, frame);
    };
    try {
      const position = await captureChannelPosition(feed, {});
      const memberships = ports.map((port) => {
        const book = new ChannelBook({
          store: new RecordStore(),
          connected: () => true,
          send: (frame) => router.subscribe(port, frame),
          catchUp: async () => undefined,
          report: () => undefined,
        });
        books.set(port.id, book);
        return book.hold(feed, {}, { position });
      });
      const first = memberships[0] ?? expect.unreachable('first');
      const second = memberships[1] ?? expect.unreachable('second');
      const failure = new TransportUnavailableError({
        transport: transport.name,
        reason: 'comparison unavailable',
      });
      if (fails) {
        const spy = spyOn(transport.retained, 'entries').mockRejectedValueOnce(failure);
        try {
          await expect(route(socket, sent.shift() ?? expect.unreachable('first add'))).rejects.toBe(
            failure,
          );
        } finally {
          spy.mockRestore();
        }
      } else await route(socket, sent.shift() ?? expect.unreachable('first add'));
      await flush();
      expect(second.state()).toBe('live');
      expect(first.state()).toBe(fails ? 'joining' : 'live');
      second.release();
      await flush();
      router.announce();
      await flush();
      expect(first.state()).toBe('live');
      first.release();
      await flush();
      expect(socket.topics.size).toBe(0);
      expect(hub.topicCount).toBe(0);
    } finally {
      uninstall();
      await hub.close();
      await transport.close();
    }
  },
);

afterAll(() => clearChannels());
