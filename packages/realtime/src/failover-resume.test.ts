// A page whose node dies goes on from its cursor on another node, at every moment it could happen:
// whatever it had been told, and however far the survivor was ahead, no commit is lost and none is told
// twice. A real `LiveClient` and two real `syncNode`s over sockets in memory, so the test alone says
// what each node has heard. Over a real bus: `multi-node.live.test.ts`.

import { expect, test } from 'bun:test';
import { RingChangeBuffer } from './change-buffer';
import type { ChangeEvent } from './changefeed';
import { ChannelHub } from './channel';
import { type ClientSocket, LiveClient } from './client';
import { ManualScheduler } from './client-harness-fixture';
import {
  askedFrom,
  audit,
  type Carried,
  commitOf,
  eachOf,
  feedQuery,
  Table,
} from './failover-audit-fixture';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { SocketRegistry } from './socket';
import { type SyncNode, type SyncWs, syncNode, type WsData } from './sync-node';
import { decode } from './sync-protocol';
import { turns } from './turns-fixture';

const BUILD = 'build-1';

/** One websocket, both ends, and what went over it in either direction. */
class Pipe implements SyncWs {
  readonly data: WsData;
  readonly #node: SyncNode;
  readonly #hear: (message: string) => void;
  readonly #say: (message: string) => void;
  #opened = (): void => undefined;
  #message = (_data: string): void => undefined;
  #closed = (_code: number): void => undefined;

  constructor(node: SyncNode, dial: number, frames: Carried[], sent: Carried[]) {
    this.data = { socketId: `sock-${crypto.randomUUID()}`, clientBuildId: BUILD };
    this.#node = node;
    this.#hear = (message) => void frames.push({ dial, frame: decode(message) });
    this.#say = (message) => void sent.push({ dial, frame: decode(message) });
  }

  open(): void {
    this.#node.websocket.open(this);
    this.#opened();
  }
  /** The node is gone, with no word to the page. */
  die(): void {
    this.#node.websocket.close(this);
    this.#closed(1006);
  }
  send(message: string): number {
    this.#hear(message);
    this.#message(message);
    return message.length;
  }
  subscribe(): void {}
  unsubscribe(): void {}
  close(): void {}
  getBufferedAmount(): number {
    return 0;
  }

  page(): ClientSocket {
    return {
      send: (data) => {
        this.#say(data);
        this.#node.websocket.message(this, data);
      },
      close: () => undefined,
      onOpen: (handler) => {
        this.#opened = handler;
      },
      onMessage: (handler) => {
        this.#message = handler;
      },
      onClose: (handler) => {
        this.#closed = handler;
      },
    };
  }
}

/** A node that hears the changes it is handed and no other. */
function startNode(table: Table) {
  const transport = new InProcessTransport();
  const sockets = new SocketRegistry();
  const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
  registry.register(feedQuery(table, 'feed'));
  const hub = new ChannelHub({ transport, sockets });
  const node = syncNode({ hub, registry, transport, sockets, buildId: BUILD });
  return { node, hear: (change: ChangeEvent) => registry.deliver(change) };
}

async function openPage(first: SyncNode) {
  const frames: Carried[] = [];
  const sent: Carried[] = [];
  const timers = new ManualScheduler();
  let target = first;
  let dials = 0;
  let pipe: Pipe | undefined;
  const client = new LiveClient({
    connect: () => {
      dials += 1;
      pipe = new Pipe(target, dials, frames, sent);
      return pipe.page();
    },
    buildId: BUILD,
    heartbeatMs: 0,
    catchUp: async () => undefined,
    scheduler: timers.schedule,
  });
  client.connect();
  const live = client.subscribeLive({ name: 'feed' }, {});
  /** Where the page stood each time it was told to draw. */
  const drawn: string[] = [];
  live.onChange(() => {
    const { lsn = '' } = live.cursor() ?? {};
    drawn.push(`${live.state()} ${String(commitOf(lsn))}`);
  });
  pipe?.open();
  await turns(2);
  return {
    frames,
    sent,
    drawn,
    /** Its node dies, and the page finds `node` where it dials next. */
    failover: async (node: SyncNode): Promise<void> => {
      target = node;
      pipe?.die();
      timers.fire();
      pipe?.open();
      await turns(2);
    },
  };
}

/** Seven rows, and every third write a delete: what is done to which row repeats after this many. */
const CYCLE = 21;
/** Every place in a cycle the page can be at when its node dies. */
const LEFT = Array.from({ length: CYCLE }, (_, at) => at);

test.each(LEFT)(
  'a page that had heard %d commits when its node died, and a survivor any number ahead',
  async (left) => {
    for (let ahead = left; ahead <= left + CYCLE; ahead += 1) {
      const table = new Table('posts');
      const [a, b] = [startNode(table), startNode(table)];
      const page = await openPage(a.node);
      // Keeps the window open on B, so that B retains what it hears.
      await openPage(b.node);
      for (let n = 1; n <= ahead; n += 1) {
        const change = table.write(n);
        if (n <= left) await a.hear(change);
        await b.hear(change);
      }
      await page.failover(b.node);
      for (const n of [ahead + 1, ahead + 2]) await b.hear(table.write(n));
      expect(askedFrom(page.sent), `survivor at ${String(ahead)}`).toEqual([null, left]);
      // Drawn once for each frame, the one that makes up for the outage too, and once as it began.
      expect(page.drawn, `survivor at ${String(ahead)}`).toEqual([
        ...Array.from({ length: left + 1 }, (_, commit) => `live ${String(commit)}`),
        `offline ${String(left)}`,
        ...[ahead, ahead + 1, ahead + 2].map((commit) => `live ${String(commit)}`),
      ]);
      expect(audit(page.frames, table), `survivor at ${String(ahead)}`).toEqual({
        told: [
          '1 snapshot 0',
          ...eachOf(1, 1, left),
          `2 patch ${String(ahead)}`,
          ...eachOf(2, ahead + 1, ahead + 2),
        ],
        again: [],
        wrong: [],
      });
    }
  },
);

// What the test above rests on: a page that is told right gives the audit nothing to say, so that it
// can say something is to be seen here.
test('the audit names a commit told twice, in a frame of its own or folded into one, and one lost', async () => {
  const table = new Table('posts');
  const node = startNode(table);
  const page = await openPage(node.node);
  for (let n = 1; n <= 4; n += 1) await node.hear(table.write(n));
  const [start, one, two, three, four] = page.frames.filter(
    ({ frame }) => frame.type === 'snapshot' || frame.type === 'patch',
  );
  if (!start || !one || !two || !three || !four) return expect.unreachable('a frame a commit');
  expect(audit([start, one, two, three, four], table)).toMatchObject({ again: [], wrong: [] });

  expect(audit([start, one, two, two, three], table).again).toEqual(['1 patch 2: insert r2 of 2']);
  expect(audit([start, one, two, one], table).again).toEqual([
    '1 patch 1',
    '1 patch 1: insert r1 of 1',
  ]);
  expect(audit([start, one, three], table).wrong).toEqual(['1 patch 3']);

  const patchesOf = ({ frame }: Carried) => (frame.type === 'patch' ? frame.patches : []);
  /** The frame that brings a page to the last commit, with what `of` say in it. */
  const folded = (...of: readonly Carried[]): Carried => {
    if (four.frame.type !== 'patch') return expect.unreachable('patch');
    return { dial: 2, frame: { ...four.frame, patches: of.flatMap(patchesOf) } };
  };
  expect(audit([start, one, two, three, folded(two, four)], table).again).toEqual([
    '2 patch 4: insert r2 of 2',
  ]);
  // Nor one that is new to the page and twice in the frame, though the rows come out right.
  expect(audit([start, one, folded(two, three, four)], table)).toMatchObject({
    again: [],
    wrong: [],
  });
  expect(audit([start, one, folded(two, three, two, four)], table)).toMatchObject({
    again: ['2 patch 4: insert r2 of 2'],
    wrong: [],
  });
});
