// The page's one socket, built the way a browser builds it. What `pageSocket` owns is the wiring —
// one client per page, a host per principal, the dial after the disk boot, a redial under a new
// principal, bye on `pagehide`, and the refusal when nothing says where the node is — so those
// cases count HOSTS through a host of their own, synchronously, and never the dials of whatever
// engines the process has alive. One case goes through the real in-page engine end to end.

import { afterEach, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { pageClient, rescope } from '@ultimat3/core/page';
import { FakeSocket, resetPage, signal } from './hooks-fixture';
import { installPageRuntime } from './page-runtime';
import { hasPageSocket, hasSyncTarget, pageSocket, resetPageSocket } from './page-socket';
import { BOOT_KEY, type BootHost, pageRealtime } from './page-store';
import { installRealtime } from './reactivity';
import type { SocketHost, SocketHostOptions } from './socket-host';
import { untilTurn } from './turns-fixture';

/** Unroutable on purpose: whatever happens, a case never reaches a real node. */
const TARGET = { url: 'ws://127.0.0.1:9/_x/sync', buildId: 'b1' };

interface CountedHost {
  readonly scope: string | null;
  readonly sockets: FakeSocket[];
  byes: number;
}

/** Hosts built for THIS case only: what pageSocket asked for, per principal, and nothing else. */
function countedHosts(): {
  readonly hosts: CountedHost[];
  readonly openHost: (options: SocketHostOptions) => SocketHost;
} {
  const hosts: CountedHost[] = [];
  return {
    hosts,
    openHost: (options) => {
      const counted: CountedHost = { scope: options.scope, sockets: [], byes: 0 };
      hosts.push(counted);
      return {
        kind: 'in-page',
        socket: () => {
          const socket = new FakeSocket();
          counted.sockets.push(socket);
          return socket;
        },
        bye: () => {
          counted.byes += 1;
        },
      };
    },
  };
}

/** A microtask chain settles: `booted.then(connect)` is promise work, never a timer. */
const microtasks = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

afterEach(() => {
  resetPageSocket();
  resetPage();
});

/** A page as the bootstrap leaves it: the page runtime installed, then this bundle's signal. */
function browserPage(sync: typeof TARGET | undefined): void {
  resetPage();
  installPageRuntime();
  installRealtime(sync === undefined ? { signal } : { signal, sync });
}

describe('pageSocket', () => {
  test('with no sync target anywhere it refuses, naming the hook that asked', () => {
    browserPage(undefined);
    let caught: unknown;
    try {
      pageSocket('useChannel');
    } catch (error) {
      caught = error;
    }
    expect(isUltimateError(caught) && caught.code).toBe('X_SYNC_UNCONFIGURED');
    expect(isUltimateError(caught) && caught.cause).toContain('useChannel()');
    expect(hasPageSocket()).toBe(false);
  });

  test('one client per page, seated where every bundle finds it, dialled once the boot is done', async () => {
    const { hosts, openHost } = countedHosts();
    resetPageSocket({ openHost });
    browserPage(TARGET);
    let boot: () => void = () => undefined;
    (globalThis as BootHost)[BOOT_KEY] = new Promise<void>((resolve) => {
      boot = resolve;
    });
    const client = pageSocket('useConnection');
    expect(pageSocket('useRecord')).toBe(client);
    expect(pageRealtime().socket).toBe(client);
    expect(pageClient().socket).toBe(client);
    expect(hasPageSocket()).toBe(true);
    expect(hosts).toHaveLength(1);

    await microtasks();
    expect(hosts[0]?.sockets).toEqual([]); // the disk restore has not landed yet
    boot();
    await microtasks();
    expect(hosts[0]?.sockets).toHaveLength(1);
    hosts[0]?.sockets[0]?.open();
    expect(client.connected).toBe(true);
  });

  // A browser whose storage is broken never answers, and the boot waits for it: the queued writes on
  // that disk may still come. The socket needs none of it, and every live read waited along.
  test('a disk that never answers holds the dial back for 20 s and no longer, and never dials twice', async () => {
    const armed = new Map<number, { readonly run: () => void; readonly ms: number }>();
    const real = [globalThis.setTimeout, globalThis.clearTimeout] as const;
    let timer = 0;
    Object.assign(globalThis, {
      setTimeout: (run: () => void, ms: number) => {
        timer += 1;
        armed.set(timer, { run, ms });
        return timer;
      },
      clearTimeout: (id: number) => armed.delete(id),
    });
    try {
      const { hosts, openHost } = countedHosts();
      resetPageSocket({ openHost });
      browserPage(TARGET);
      let boot: () => void = () => undefined;
      (globalThis as BootHost)[BOOT_KEY] = new Promise<void>((resolve) => {
        boot = resolve;
      });
      pageSocket('useConnection');
      await microtasks();
      expect([...armed.values()].map((one) => one.ms)).toEqual([20_000]);
      expect(hosts[0]?.sockets).toEqual([]);
      for (const { run } of armed.values()) run();
      await microtasks();
      expect(hosts[0]?.sockets).toHaveLength(1);
      hosts[0]?.sockets[0]?.open();
      boot();
      await microtasks();
      expect(hosts[0]?.sockets).toHaveLength(1);

      // And a page torn down while it waits is not dialled for.
      armed.clear();
      browserPage(TARGET);
      (globalThis as BootHost)[BOOT_KEY] = new Promise<void>(() => undefined);
      pageSocket('useConnection');
      await microtasks();
      expect(armed.size).toBe(1);
      resetPageSocket();
      expect(armed.size).toBe(0);
    } finally {
      [globalThis.setTimeout, globalThis.clearTimeout] = real;
    }
  });

  test('pagehide says bye to the host', async () => {
    const { hosts, openHost } = countedHosts();
    resetPageSocket({ openHost });
    browserPage(TARGET);
    pageSocket('useConnection');
    dispatchEvent(new Event('pagehide'));
    expect(hosts.map((host) => host.byes)).toEqual([1]);
  });

  // A page going into the back/forward cache may come back: saying bye there released the port,
  // and the restored page dialled a port nobody read. It re-hosts on `pageshow` instead.
  test('a bfcache pagehide keeps the host, and the restore re-hosts and redials', async () => {
    const { hosts, openHost } = countedHosts();
    resetPageSocket({ openHost });
    browserPage(TARGET);
    const client = pageSocket('useConnection');
    await microtasks();
    hosts[0]?.sockets[0]?.open();
    const cached = (type: string): Event => Object.assign(new Event(type), { persisted: true });

    dispatchEvent(cached('pagehide'));
    expect(hosts.map((host) => host.byes)).toEqual([0]);
    dispatchEvent(cached('pageshow'));
    expect(hosts.map((host) => [host.byes, host.sockets.length])).toEqual([
      [1, 1],
      [0, 1],
    ]);
    hosts[1]?.sockets[0]?.open();
    expect(client.connected).toBe(true);
  });

  // A laptop waking from sleep, or a tab brought back, must not sit out a backoff armed while it
  // was gone: `online` and a visible `visibilitychange` dial at once; a hidden one does not.
  test('online, and the tab made visible, redial at once; a hidden tab waits', async () => {
    const { hosts, openHost } = countedHosts();
    resetPageSocket({ openHost });
    const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    const had = Reflect.get(globalThis, 'document');
    Reflect.set(globalThis, 'document', doc);
    try {
      browserPage(TARGET);
      const client = pageSocket('useConnection');
      await microtasks();
      const sockets = (): FakeSocket[] => hosts[0]?.sockets ?? [];
      sockets()[0]?.open();
      sockets()[0]?.close(1006);
      expect(client.connected).toBe(false);

      doc.dispatchEvent(new Event('visibilitychange'));
      expect(sockets()).toHaveLength(1); // still hidden: the armed backoff stands

      doc.visibilityState = 'visible';
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(sockets()).toHaveLength(2);

      sockets()[1]?.close(1006);
      dispatchEvent(new Event('online'));
      expect(sockets()).toHaveLength(3);
    } finally {
      resetPageSocket();
      Reflect.set(globalThis, 'document', had);
    }
  });

  test('a new principal leaves the old host and dials exactly once on a host of its own', async () => {
    const { hosts, openHost } = countedHosts();
    resetPageSocket({ openHost });
    browserPage(TARGET);
    const client = pageSocket('useConnection');
    await microtasks();
    hosts[0]?.sockets[0]?.open();
    expect(client.connected).toBe(true);

    const next = `${pageClient().scope.principal ?? 'nobody'}-next`;
    rescope(next);
    expect(hosts.map((host) => [host.scope, host.byes, host.sockets.length])).toEqual([
      [hosts[0]?.scope ?? null, 1, 1],
      [next, 0, 1],
    ]);
    hosts[1]?.sockets[0]?.open();
    expect(client.connected).toBe(true);
  });
});

describe('pageSocket over the real in-page engine', () => {
  class FakeWebSocket {
    static opened: FakeWebSocket[] = [];
    readonly closes: (number | undefined)[] = [];
    bufferedAmount = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    constructor(readonly url: string) {
      FakeWebSocket.opened.push(this);
    }
    send(): void {}
    close(code?: number): void {
      this.closes.push(code);
    }
  }
  const realWebSocket = globalThis.WebSocket;
  /** A `MessageChannel` hop is a task, not a promise: one turn each, awaited by condition. */
  const until = (check: () => boolean): Promise<void> => untilTurn(check, 'the page socket');

  afterEach(() => {
    globalThis.WebSocket = realWebSocket;
    FakeWebSocket.opened = [];
  });

  test('the page dials the node at the build-carrying url and comes up when it opens', async () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    browserPage(TARGET);
    const client = pageSocket('useConnection');
    // Found by url, never by position: an engine another file left alive in this process can
    // redial through the swapped constructor first, and that dial is not this page's.
    const url = `${TARGET.url}?build=b1&refused=frame`;
    const mine = (): FakeWebSocket | undefined =>
      FakeWebSocket.opened.find((socket) => socket.url === url);
    await until(() => mine() !== undefined);
    expect(mine()?.url).toBe(url);
    mine()?.onopen?.();
    await until(() => client.connected);
    expect(client.connected).toBe(true);
  });
});

describe('hasSyncTarget', () => {
  test('answers whether a live hook could reach a sync node, before any hook ran', () => {
    browserPage(undefined);
    expect(hasSyncTarget()).toBe(false);
    browserPage(TARGET);
    expect(hasSyncTarget()).toBe(true);
    // Asking dials nothing: no socket is seated by the question.
    expect(hasPageSocket()).toBe(false);
  });

  test('a page whose only target is the ultimate-sync meta (`x build`) has one, and dials nothing', () => {
    browserPage(undefined);
    const had = {
      document: Reflect.has(globalThis, 'document'),
      location: Reflect.has(globalThis, 'location'),
    };
    const saved = {
      document: Reflect.get(globalThis, 'document'),
      location: Reflect.get(globalThis, 'location'),
    };
    Reflect.set(globalThis, 'document', {
      querySelector: (selector: string) =>
        selector === 'meta[name="ultimate-sync"]' ? { getAttribute: () => '/_x/sync' } : null,
    });
    Reflect.set(globalThis, 'location', { href: 'https://app.test/inbox' });
    try {
      expect(hasSyncTarget()).toBe(true);
      expect(hasPageSocket()).toBe(false);
    } finally {
      for (const key of ['document', 'location'] as const) {
        if (had[key]) Reflect.set(globalThis, key, saved[key]);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
});
