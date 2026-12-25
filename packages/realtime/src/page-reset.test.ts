// The one test reset of a page: what an app's island test calls between cases instead of reaching
// into `Symbol.for('ultimate.realtime')`. It acts on `globalThis`, because the socket an island
// test must close was built by the CHUNK's copy of this package, never the test's.

import { afterEach, describe, expect, test } from 'bun:test';
import { pageClient } from '@ultimat3/core/page';
import { FakeSocket, signal } from './hooks-fixture';
import { resetPageRealtime } from './index';
import { memoryLocalStore } from './local-store-idb';
import { OUTBOX_KEY } from './outbox-slot';
import { localOutbox } from './page-outbox';
import { installPageRuntime } from './page-runtime';
import { hasPageSocket, pageSocket, resetPageSocket } from './page-socket';
import { BOOT_KEY, BOOT_RELEASE_KEY, pageRealtime, peekPageRealtime } from './page-store';
import { installRealtime } from './reactivity';

const TARGET = { url: 'ws://127.0.0.1:9/_x/sync', buildId: 'b1' };

afterEach(() => {
  resetPageRealtime();
});

/** A page whose socket dials a fake through a host of this case's own; answers its byes. */
function pageWithSocket(): { readonly byes: () => number } {
  let byes = 0;
  resetPageSocket({
    openHost: () => ({
      kind: 'in-page',
      socket: () => new FakeSocket(),
      bye: () => {
        byes += 1;
      },
    }),
  });
  installPageRuntime();
  installRealtime({ signal, sync: TARGET });
  pageSocket('useQuery');
  return { byes: () => byes };
}

describe('resetPageRealtime', () => {
  test('closes the page socket and drops every page global the realtime client keeps', () => {
    const { byes } = pageWithSocket();
    const host = globalThis as Record<symbol, unknown>;
    host[OUTBOX_KEY] = { ready: Promise.resolve() };
    Object.defineProperty(host, BOOT_KEY, { value: Promise.resolve(), configurable: true });
    Object.defineProperty(host, BOOT_RELEASE_KEY, { value: () => undefined, configurable: true });
    expect(hasPageSocket()).toBe(true);
    // Published where another bundle's copy of this package can reach it.
    expect(peekPageRealtime()?.closeSocket).toBeTypeOf('function');

    resetPageRealtime();

    expect(byes()).toBe(1);
    expect(peekPageRealtime()).toBeUndefined();
    for (const key of [OUTBOX_KEY, BOOT_KEY, BOOT_RELEASE_KEY]) expect(host[key]).toBeUndefined();
    expect(pageClient().store).toBeUndefined();
    expect(pageClient().socket).toBeUndefined();
  });

  // What an app's island test has: the socket was built by the chunk's own copy of this package,
  // whose module state the test cannot see — only the page object both copies share.
  test("closes a socket another bundle's copy built, through the page object", () => {
    installPageRuntime();
    let closed = 0;
    pageRealtime().closeSocket = () => {
      closed += 1;
    };

    resetPageRealtime();

    expect(closed).toBe(1);
    expect(peekPageRealtime()).toBeUndefined();
  });

  // A queued write is asked about by a timer: left armed, it sent the last test's write into the next
  // one, whose `fetch` counts what it is given.
  test("lets go of the page's outbox: nothing it queued is sent after", async () => {
    const armed = new Set<() => void>();
    const sent: string[] = [];
    const outbox = localOutbox({
      local: memoryLocalStore(),
      principal: () => 'u1',
      overlays: () => undefined,
      send: async ({ key }) => void sent.push(key),
      schedule: (run) => {
        armed.add(run);
        return () => armed.delete(run);
      },
    });
    Object.defineProperty(globalThis, OUTBOX_KEY, { value: outbox, configurable: true });
    await outbox.enqueue({ key: 'n1', name: 'addNote', input: {} });
    expect(armed.size).toBe(1);

    resetPageRealtime();

    expect(armed.size).toBe(0);
    await outbox.replay();
    expect(sent).toEqual([]);
    expect(armed.size).toBe(0);
  });

  test('is safe on a page nothing touched, and twice', () => {
    resetPageRealtime();
    resetPageRealtime();
    expect(peekPageRealtime()).toBeUndefined();
  });
});
