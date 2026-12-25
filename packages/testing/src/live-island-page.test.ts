// The page double an app's live-island test stands on, driven by the realtime client itself: the
// real `useQuery` dials it, speaks frames through it, and finds no page once it is disposed.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { PROTOCOL_VERSION, useQuery } from '@ultimat3/realtime';
import { installPageRuntime } from '@ultimat3/realtime/page-runtime';
import type { LiveIslandPage } from './live-island-page';
import { liveIslandPage } from './live-island-page';

const NATIVE = globalThis.WebSocket;
const until = async (done: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 200 && !done(); turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

let page: LiveIslandPage | undefined;
afterEach(() => {
  page?.[Symbol.dispose]();
  page = undefined;
  globalThis.WebSocket = NATIVE;
});

/** What `mountIsland({ globals: { WebSocket: page.WebSocket } })` and the chunk's bootstrap do. */
function open(...options: Parameters<typeof liveIslandPage>): LiveIslandPage {
  page = liveIslandPage(...options);
  Reflect.set(globalThis, 'WebSocket', page.WebSocket);
  installPageRuntime();
  return page;
}

describe('liveIslandPage', () => {
  test('a live hook dials the page’s one socket, and a delivered snapshot is its rows', async () => {
    const { sockets } = open();
    const list = useQuery<{ id: string }>({ name: 'feed', live: true }, {});
    await until(() => sockets.length > 0);
    expect(sockets).toHaveLength(1);
    const [socket] = sockets;
    expect(socket?.url).toStartWith('ws://localhost:3001');

    socket?.open();
    await until(() => socket?.frames().some((frame) => frame.type === 'subscribe') === true);
    const frames = socket?.frames() ?? [];
    expect(frames[0]).toMatchObject({ type: 'hello', v: PROTOCOL_VERSION, buildId: 'test' });
    const subscribe = frames.find((frame) => frame.type === 'subscribe');
    expect(subscribe).toMatchObject({ target: { kind: 'query', qid: 'feed' } });
    expect(list().status).toBe('pending');

    socket?.deliver({
      type: 'snapshot',
      v: PROTOCOL_VERSION,
      sid: subscribe?.type === 'subscribe' ? subscribe.sid : '',
      rows: [{ id: 'p1' }],
      cursor: { qid: 'q', lsn: '1', ids: ['p1'], at: 0 },
      entity: 'posts',
    });
    await until(() => list().status !== 'pending');
    expect(list()).toMatchObject({ status: 'ready', data: [{ id: 'p1' }] });
    list.release();
  });

  test('accept() answers the socket once the island dialled it and subscribed', async () => {
    const opened = open();
    const list = useQuery({ name: 'feed', live: true }, {});
    // Why the wait is the page's: beside the mount there is no socket yet to open.
    expect(opened.sockets).toHaveLength(0);
    const socket = await opened.accept();
    expect(socket.frames().map((frame) => frame.type)).toEqual(['hello', 'subscribe']);
    list.release();
  });

  test('accept() on a page nothing dials is refused, naming what to pass', async () => {
    const refused = await open()
      .accept()
      .catch((error: unknown) => error);
    expect(refused).toBeUltimateError('X_INVARIANT');
    expect((refused as { fix: string }).fix).toContain('globals: { WebSocket: page.WebSocket }');
  });

  // An idle loop runs hundreds of turns in a millisecond, and a dial may wait on a file or a fetch.
  // The dial comes once accept() has itself asked for 300 ms, so a slow machine delays both alike.
  test('accept() waits for the dial in real time, however many turns the loop makes of it', async () => {
    const opened = open();
    const native = globalThis.setTimeout;
    const dialled: ReturnType<typeof useQuery>[] = [];
    let asked = 0;
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((
      run: () => void,
      ms = 0,
    ) => {
      asked += ms;
      if (asked >= 300) {
        timers.mockRestore();
        dialled.push(useQuery({ name: 'feed', live: true }, {}));
      }
      return native(run, ms);
    }) as typeof setTimeout);
    try {
      const socket = await opened.accept();
      expect(socket.frames().map((frame) => frame.type)).toEqual(['hello', 'subscribe']);
      expect(dialled).toHaveLength(1);
    } finally {
      timers.mockRestore();
      for (const list of dialled) list.release();
    }
  });

  test('accept() on a socket nothing subscribes on is refused, never answered', async () => {
    const opened = open();
    new opened.WebSocket('ws://localhost:3001');
    const refused = await opened.accept().catch((error: unknown) => error);
    expect(refused).toBeUltimateError('X_INVARIANT');
    expect((refused as { cause: string }).cause).toContain('subscribed to nothing');
    expect((refused as { fix: string }).fix).toStartWith('page.sockets[0]?.open()');
  });

  test('the sync target is the caller’s when it names one', async () => {
    const { sockets } = open({ url: 'ws://sync.test:9', buildId: 'b7' });
    useQuery({ name: 'feed', live: true }, {});
    await until(() => sockets.length > 0);
    expect(sockets[0]?.url).toStartWith('ws://sync.test:9');
  });

  test('disposed, the page is gone: the next one starts with no socket of this one’s', async () => {
    const first = open();
    useQuery({ name: 'feed', live: true }, {});
    await until(() => first.sockets.length > 0);
    first[Symbol.dispose]();
    expect(useQuery({ name: 'feed', live: true }, {})().status).toBe('pending');
    const second = open();
    useQuery({ name: 'feed', live: true }, {});
    await until(() => second.sockets.length > 0);
    expect([first.sockets.length, second.sockets.length]).toEqual([1, 1]);
  });
});
