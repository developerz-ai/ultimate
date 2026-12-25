// The page a live island runs in, for a test: where its socket dials and the `WebSocket` it dials
// with. A document's `<head>` names the sync node and a browser supplies the socket; `mountIsland`'s
// micro-DOM has neither, so every live-island test wrote both by hand.

import { assert } from '@ultimat3/core';
import type { Frame } from '@ultimat3/realtime';
import { decode, encode, installRealtime, resetPageRealtime } from '@ultimat3/realtime';
import { type RetryBudget, retryUntil } from './retry';

/** One connection the island opened. The test is the server: it opens, delivers and reads. */
export interface PageSocket {
  readonly url: string;
  /** Accept the connection: the client says hello and sends what it subscribed to. */
  open(): void;
  /** Send the island one frame, as the sync node would. */
  deliver(frame: Frame): void;
  /** Every frame the island sent, decoded, oldest first. */
  frames(): readonly Frame[];
}

/** `Disposable`: the page state is process-global, and left behind it is the next file's page. */
export interface LiveIslandPage extends Disposable {
  /** For `mountIsland`'s `globals`: `{ WebSocket: page.WebSocket }`. */
  readonly WebSocket: new (
    url: string,
  ) => object;
  /** Every socket opened on this page, oldest first. One page holds one; a redial is the next. */
  readonly sockets: readonly PageSocket[];
  /**
   * Wait for the island to dial, accept, and answer the socket once the client has subscribed: the
   * dial comes some turns after the mount, so `sockets[0]?.open()` beside it reaches no socket and
   * the test asserts nothing. A page nothing dials is refused, never answered, and so is a socket
   * nothing subscribes on.
   */
  accept(): Promise<PageSocket>;
}

export interface LiveIslandPageOptions {
  /** Default `ws://localhost:3001`, the port `x dev` syncs on. */
  readonly url?: string;
  /** Default `test`. */
  readonly buildId?: string;
}

/**
 * What the dial, then the client's first frames, may each take: the mount's own reads are behind them.
 * Real milliseconds between looks, because turns are no wait: an idle loop runs 200 of them in one.
 */
const ARRIVAL: RetryBudget = { timeout: 1_000, interval: 10 };

/** Install the page. Call before the mount, and dispose after the island. */
export function liveIslandPage(options: LiveIslandPageOptions = {}): LiveIslandPage {
  const sockets: PageSocket[] = [];
  // Only what the page socket touches of a browser's `WebSocket`.
  class TestSocket implements PageSocket {
    readonly url: string;
    readonly bufferedAmount = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { readonly data: string }) => void) | null = null;
    onclose: ((event: { readonly code: number }) => void) | null = null;
    readonly #sent: string[] = [];

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }

    send(data: string): void {
      this.#sent.push(data);
    }

    close(code = 1000): void {
      this.onclose?.({ code });
    }

    open(): void {
      this.onopen?.();
    }

    deliver(frame: Frame): void {
      this.onmessage?.({ data: encode(frame) });
    }

    frames(): readonly Frame[] {
      return this.#sent.map((data) => decode(data));
    }
  }

  // The signal is this copy's: the mounted chunk's bootstrap installs its own Solid's.
  installRealtime({
    signal: <T>(initial: T): [() => T, (next: T) => void] => {
      let held = initial;
      return [
        () => held,
        (next) => {
          held = next;
        },
      ];
    },
    sync: { url: options.url ?? 'ws://localhost:3001', buildId: options.buildId ?? 'test' },
  });
  const accept = async (): Promise<PageSocket> => {
    const { last: socket } = await retryUntil(
      async () => sockets.at(-1),
      (dialled) => dialled !== undefined,
      ARRIVAL,
    );
    assert(
      socket !== undefined,
      'accept() waited for a socket and nothing on this page dialled one',
      'mountIsland({ …, globals: { WebSocket: page.WebSocket } }) before page.accept(), over an island that calls a live hook (useQuery(ref, input) on a live: true query, useChannel)',
    );
    socket.open();
    const { matched } = await retryUntil(
      async () => socket.frames().some((frame) => frame.type === 'subscribe'),
      Boolean,
      ARRIVAL,
    );
    assert(
      matched,
      'accept() opened the socket this page dialled, and the client subscribed to nothing on it',
      'page.sockets[0]?.open() for an island that holds a socket and reads nothing live; otherwise page.accept() after what makes it read: the props, or the click, its live hook waits for',
    );
    return socket;
  };
  return { WebSocket: TestSocket, sockets, accept, [Symbol.dispose]: resetPageRealtime };
}
