// The page a live island runs in, for a test: where its socket dials and the `WebSocket` it dials
// with. A document's `<head>` names the sync node and a browser supplies the socket; `mountIsland`'s
// micro-DOM has neither, so every live-island test wrote both by hand.

import type { Frame } from '@ultimat3/realtime';
import { decode, encode, installRealtime, resetPageRealtime } from '@ultimat3/realtime';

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
}

export interface LiveIslandPageOptions {
  /** Default `ws://localhost:3001`, the port `x dev` syncs on. */
  readonly url?: string;
  /** Default `test`. */
  readonly buildId?: string;
}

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
  return { WebSocket: TestSocket, sockets, [Symbol.dispose]: resetPageRealtime };
}
