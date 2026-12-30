// A page of an events-only channel that says which shared position it was read at, on a seat that is
// held until its policy has answered: it is compared once it is admitted, and no event it did not hear
// leaves it thinking it is current.

import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { type Actor, userActor } from '@ultimat3/core';
import { RingChangeBuffer } from './change-buffer';
import { ChannelHub } from './channel';
import { channel } from './channel-decl';
import { MAX_SEAT_PAGES } from './channel-position';
import { presenceEvent } from './channel-presence';
import { captureChannelPosition, installChannelTransport } from './channel-publish';
import { clearChannels } from './channel-registry';
import { ChannelBook } from './client-channels';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { RecordStore } from './record-store';
import { SocketRegistry, SyncSocket } from './socket';
import { frameRouter } from './sync-frames';
import { decode, type Frame } from './sync-protocol';
import { turns } from './turns-fixture';

type Verdict = 'yes' | 'no' | 'failed';
let says: Verdict = 'yes';
/** How often the policy was asked. */
let asked = 0;

const feed = channel('page-hold', {
  params: [],
  events: true,
  policy: {
    kind: 'allow',
    label: 'feed:read',
    permissions: [],
    children: [],
    run: () =>
      says === 'no' ? { allowed: false, code: 'X_FORBIDDEN', reason: 'no' } : { allowed: true },
  },
  row: async () => {
    asked += 1;
    if (says === 'failed') void JSON.parse('{');
    return {};
  },
});
const NAME = feed.topic({});

beforeEach(() => {
  says = 'yes';
  asked = 0;
});
afterAll(() => clearChannels());

const member = (id: string): Actor => userActor({ id, orgId: 'o1', roles: ['member'] });

/** One node, and one page of ada's that is wired to it as a browser's is. */
async function world() {
  const transport = new InProcessTransport();
  const uninstall = installChannelTransport(transport);
  const sockets = new SocketRegistry();
  const hub = new ChannelHub({ transport, sockets, channels: [feed] });
  const sent: Extract<Frame, { type: 'subscribe' }>[] = [];
  let last: Frame | undefined;
  const heard: Frame[] = [];
  let buffered = 0;
  const book = new ChannelBook({
    store: new RecordStore(),
    connected: () => true,
    send: (frame) => {
      if (frame.type === 'subscribe') sent.push(frame);
    },
    catchUp: async () => undefined,
    report: () => undefined,
  });
  const socket = new SyncSocket({
    ws: {
      send: (data) => {
        const frame = decode(data);
        heard.push(frame);
        if (frame.type === 'events') book.event(frame);
        if (frame.type === 'replay-gap') book.gap(frame);
        return data.length;
      },
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => buffered,
    },
    clientBuildId: 'b',
    serverBuildId: 'b',
    actor: member('ada'),
  });
  sockets.add(socket);
  const route = frameRouter({
    hub,
    registry: new LiveQueryRegistry({ source: new RingChangeBuffer() }),
    buildId: 'b',
  });
  /** What the page asked, answered by the node. */
  const flush = async (): Promise<void> => {
    for (const frame of sent.splice(0)) {
      last = frame;
      await route(socket, frame);
    }
  };
  /** The same question once more, as a worker that several tabs share asks it. */
  const repeat = async (): Promise<void> => route(socket, last ?? expect.unreachable('unasked'));
  const reads: string[] = [];
  const hold = async (page = 'page') => {
    const position = await captureChannelPosition(feed, {});
    return book.hold(feed, {}, { position, onGap: () => reads.push(page) });
  };
  return {
    transport,
    hub,
    socket,
    book,
    heard,
    reads,
    hold,
    flush,
    repeat,
    publish: () => hub.publishEvent(feed, {}, { changed: true }),
    /** The page's socket takes nothing more, until it has drained. */
    fill: () => {
      buffered = Number.MAX_SAFE_INTEGER;
    },
    drain: () => {
      buffered = 0;
      hub.drained(socket);
    },
    /** What each roster said of the position its page was read at. */
    verdicts: () =>
      heard.flatMap((frame) =>
        frame.type === 'events' && frame.comparisonVerdict ? [frame.comparisonVerdict] : [],
      ),
    async [Symbol.asyncDispose]() {
      uninstall();
      await hub.close();
      await transport.close();
    },
  };
}

describe('a page that was current as its seat was held', () => {
  test('reads again after an event it did not hear, and hears of it only with the yes', async () => {
    await using node = await world();
    const page = await node.hold();
    await node.flush();
    expect(page.state()).toBe('live');
    says = 'failed';
    await node.hub.onActorChange(node.socket, member('bob'));
    node.heard.length = 0;
    await node.publish();
    await node.publish();
    expect(node.heard).toEqual([]);
    says = 'yes';
    await node.hub.onActorChange(node.socket, member('bob'));
    expect(node.reads).toEqual(['page']);
    expect(page.state()).toBe('catching-up');
    expect(node.heard).toHaveLength(1);
  });

  test('goes on as it was where none went by, whatever it heard before', async () => {
    await using node = await world();
    const page = await node.hold();
    await node.flush();
    await node.publish();
    says = 'failed';
    await node.hub.onActorChange(node.socket, member('bob'));
    // Who is in the room is no change to a page.
    const eve = { id: 's-9', actorId: 'eve', meta: {}, updatedAt: 1 };
    await node.hub.emit(NAME, presenceEvent('leave', [eve]));
    says = 'yes';
    node.heard.length = 0;
    await node.hub.onActorChange(node.socket, member('bob'));
    expect(node.heard).toEqual([]);
    expect(page.state()).toBe('live');
  });

  test('refused, is told nothing of what went by', async () => {
    await using node = await world();
    await node.hold();
    await node.flush();
    says = 'failed';
    await node.hub.onActorChange(node.socket, member('bob'));
    node.heard.length = 0;
    await node.publish();
    says = 'no';
    expect(await node.hub.onActorChange(node.socket, member('bob'))).toEqual([NAME]);
    expect(node.heard).toEqual([]);
  });

  test('is one of several, and each reads again', async () => {
    await using node = await world();
    await node.hold('old');
    await node.publish();
    await node.hold('new');
    await node.flush();
    expect(node.reads).toEqual(['old']);
    says = 'failed';
    await node.hub.onActorChange(node.socket, member('bob'));
    await node.publish();
    says = 'yes';
    await node.hub.onActorChange(node.socket, member('bob'));
    expect(node.reads).toEqual(['old', 'new']);
  });
});

describe('a notice that finds the socket full', () => {
  test('is sent once it drains, and once', async () => {
    await using node = await world();
    const page = await node.hold();
    await node.flush();
    says = 'failed';
    await node.hub.onActorChange(node.socket, member('bob'));
    await node.publish();
    says = 'yes';
    node.heard.length = 0;
    node.fill();
    await node.hub.onActorChange(node.socket, member('bob'));
    expect([node.heard, node.reads]).toEqual([[], []]);
    node.drain();
    node.drain();
    expect(node.heard).toHaveLength(1);
    expect([page.state(), node.reads]).toEqual(['catching-up', ['page']]);
  });

  test('is not pushed out by the next ones: every page that missed an event is told', async () => {
    await using node = await world();
    const missed = async (name: string): Promise<void> => {
      says = 'yes';
      const target = { kind: 'channel', channel: feed.name, params: {} } as const;
      const eventPosition = await captureChannelPosition(feed, {});
      positions.set(eventPosition, name);
      await node.hub.subscribeChannel(node.socket, { ...target, eventPosition });
      node.fill();
      says = 'failed';
      await node.hub.onActorChange(node.socket, member('bob'));
      await node.publish();
      says = 'yes';
      await node.hub.onActorChange(node.socket, member('bob'));
    };
    const positions = new Map<string, string>();
    const names = Array.from({ length: MAX_SEAT_PAGES + 4 }, (_, page) => `page-${page}`);
    for (const name of names) await missed(name);
    node.heard.length = 0;
    node.drain();
    const told = node.heard.map((frame) =>
      frame.type === 'replay-gap' ? positions.get(frame.eventPosition ?? '') : frame.type,
    );
    expect(told).toEqual(names);
  });

  test('is one of so many: a page there is no room for reads again by its own answer', async () => {
    await using node = await world();
    using compared = spyOn(node.transport.retained, 'entries');
    const pages: ReturnType<typeof node.book.hold>[] = [];
    for (const more of [MAX_SEAT_PAGES, MAX_SEAT_PAGES, 3]) {
      for (const last = pages.length + more; pages.length < last; ) {
        const position = `page-${pages.length}`;
        pages.push(node.book.hold(feed, {}, { position, onGap: () => node.reads.push(position) }));
        compared.mockResolvedValueOnce([{ member: 'position', value: position, expiresAt: 1 }]);
        await node.flush();
      }
      node.fill();
      says = 'failed';
      await node.hub.onActorChange(node.socket, member('bob'));
      await node.publish();
      says = 'yes';
      await node.hub.onActorChange(node.socket, member('bob'));
    }
    expect(node.reads).toEqual([]);
    const names = pages.map((_, page) => `page-${page}`);
    node.drain();
    expect(node.reads).toEqual(names.slice(0, 2 * MAX_SEAT_PAGES));
    // The answer of the last three found the socket full too. They are not current, and ask again.
    node.book.beat();
    await node.flush();
    expect(node.reads.toSorted()).toEqual(names.toSorted());
  });

  test('waits for the yes where the seat is held again before it drains', async () => {
    await using node = await world();
    await node.hold();
    await node.flush();
    says = 'failed';
    await node.hub.onActorChange(node.socket, member('bob'));
    await node.publish();
    says = 'yes';
    node.heard.length = 0;
    node.fill();
    await node.hub.onActorChange(node.socket, member('bob'));
    says = 'failed';
    await node.hub.onActorChange(node.socket, member('cleo'));
    node.drain();
    expect(node.heard).toEqual([]);
    says = 'yes';
    await node.hub.onActorChange(node.socket, member('cleo'));
    expect(node.reads).toEqual(['page']);
  });
});

describe('a page that asks again on a seat it has', () => {
  test('is asked about each time, and once as it comes', async () => {
    await using node = await world();
    await node.hold();
    await node.flush();
    expect([asked, node.verdicts()]).toEqual([1, ['unchanged']]);
    await node.repeat();
    expect([asked, node.verdicts()]).toEqual([2, ['unchanged', 'unchanged']]);
  });

  test('is refused where the policy no longer lets it in, and hears nothing more', async () => {
    await using node = await world();
    await node.hold();
    await node.flush();
    node.heard.length = 0;
    says = 'no';
    await expect(node.repeat()).rejects.toMatchObject({ code: 'X_TOPIC_FORBIDDEN' });
    await node.publish();
    expect(node.hub.topicsOf(node.socket)).toEqual([]);
    expect(node.heard).toEqual([]);
  });

  test('is held where the policy cannot be asked, and is not told it is current', async () => {
    await using node = await world();
    await node.hold();
    await node.flush();
    node.heard.length = 0;
    says = 'failed';
    await node.repeat();
    await node.publish();
    expect(node.heard).toEqual([]);
    says = 'yes';
    await node.hub.onActorChange(node.socket, member('ada'));
    expect(node.reads).toEqual(['page']);
  });
});

describe('a page whose seat nobody has decided', () => {
  test('is neither compared nor told it is current, until its own beat is admitted', async () => {
    await using node = await world();
    // Seated for ada, held for bob: his page asks while the policy cannot be reached.
    await node.hub.subscribeChannel(node.socket, {
      kind: 'channel',
      channel: feed.name,
      params: {},
    });
    says = 'failed';
    await node.hub.onActorChange(node.socket, member('bob'));
    const page = await node.hold();
    await node.publish();
    using compared = spyOn(node.transport.retained, 'entries');
    node.heard.length = 0;
    await node.flush();
    expect(compared).not.toHaveBeenCalled();
    expect(node.heard).toEqual([]);
    expect(page.state()).toBe('joining');
    says = 'yes';
    node.book.beat();
    await node.flush();
    expect(node.reads).toEqual(['page']);
    expect(page.state()).toBe('catching-up');
  });

  test('is still told where the seat was held while the positions were compared', async () => {
    await using node = await world();
    const page = await node.hold();
    const read = node.transport.retained.entries.bind(node.transport.retained);
    const compared = Promise.withResolvers<void>();
    using slow = spyOn(node.transport.retained, 'entries').mockImplementationOnce(async (key) => {
      const entries = await read(key);
      await compared.promise;
      return entries;
    });
    const joining = node.flush();
    await turns(1);
    expect(slow).toHaveBeenCalledTimes(1);
    // Read as unchanged, and then an event passes the held seat by.
    says = 'failed';
    await node.hub.onActorChange(node.socket, member('bob'));
    await node.publish();
    says = 'yes';
    await node.hub.onActorChange(node.socket, member('bob'));
    compared.resolve();
    await joining;
    expect(node.reads).toEqual(['page']);
    expect(page.state()).toBe('catching-up');
    // The roster says so too: the notice alone may be dropped on a full socket.
    expect(node.verdicts()).toEqual(['changed']);
  });

  test('is current with the beat that is admitted, where nothing went by', async () => {
    await using node = await world();
    const target = { kind: 'channel', channel: feed.name, params: {} } as const;
    await node.hub.subscribeChannel(node.socket, target);
    says = 'failed';
    await node.hub.onActorChange(node.socket, member('bob'));
    const page = await node.hold();
    await node.flush();
    says = 'yes';
    node.book.beat();
    await node.flush();
    expect(node.verdicts()).toEqual(['unchanged']);
    expect([page.state(), node.reads]).toEqual(['live', []]);
  });

  test('is told with the yes what the comparison found while it was held', async () => {
    await using node = await world();
    await node.hold();
    await node.publish();
    const read = node.transport.retained.entries.bind(node.transport.retained);
    using _held = spyOn(node.transport.retained, 'entries').mockImplementationOnce(async (key) => {
      const entries = await read(key);
      says = 'failed';
      await node.hub.onActorChange(node.socket, member('bob'));
      return entries;
    });
    await node.flush();
    expect(node.heard).toEqual([]);
    says = 'yes';
    await node.hub.onActorChange(node.socket, member('bob'));
    expect(node.reads).toEqual(['page']);
  });
});

test('a page released its position long ago: a seat remembers the newest ones only', async () => {
  await using node = await world();
  const shared = spyOn(node.transport.retained, 'entries');
  for (let page = 0; page < MAX_SEAT_PAGES + 4; page += 1) {
    const eventPosition = `page-${page}`;
    const target = { kind: 'channel', channel: feed.name, params: {}, eventPosition } as const;
    shared.mockResolvedValueOnce([{ member: 'position', value: eventPosition, expiresAt: 1 }]);
    await node.hub.subscribeChannel(node.socket, target);
  }
  shared.mockRestore();
  says = 'failed';
  await node.hub.onActorChange(node.socket, member('bob'));
  node.heard.length = 0;
  await node.publish();
  says = 'yes';
  await node.hub.onActorChange(node.socket, member('bob'));
  const told = node.heard.map((frame) => frame.type === 'replay-gap' && frame.eventPosition);
  expect(told).toEqual(Array.from({ length: MAX_SEAT_PAGES }, (_, page) => `page-${page + 4}`));
});
