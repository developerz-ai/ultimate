// The node refusing the PAGE rather than one read: its session, said on a socket it then closes
// (`sync-upgrade.ts`). Believed only after half a minute of it, because a token may be mid-refresh,
// and never the end of it: the page says `failed` and goes on asking, so a session that comes back
// heals every read by itself.

import type { Registration } from './live-rows';
import type { Frame } from './sync-protocol';

/** Both, before a refusal is news: a slow curve makes few dials, a slept laptop one long gap. */
const DIALS = 3;
const SPAN_MS = 30_000;

/** The default reporter: `console.error`, never core's `logger` — that writes `process.stderr`. */
export const reportToConsole = (error: unknown): void => {
  console.error(error);
};

/** Whether this frame is the node refusing the session: no word of welcome, whatever it follows. */
export const refusesSession = (frame: Frame): boolean =>
  frame.type === 'ack' && frame.error?.code === 'X_SOCKET_UNAUTHENTICATED';

export class RefusedDials {
  /** The refusal every live read and channel shows, until the node admits this page. */
  standing: unknown;
  #inARow = 0;
  #since = 0;

  /** The last word was a refusal: an open socket is one more dial, not yet a connection. */
  get doubted(): boolean {
    return this.#inARow > 0;
  }

  /** One more refused dial. `true` for the one that makes it stand. */
  heard(error: unknown, now: number): boolean {
    if (this.#inARow === 0) this.#since = now;
    this.#inARow += 1;
    if (this.standing !== undefined) return false;
    if (this.#inARow < DIALS || now - this.#since < SPAN_MS) return false;
    this.standing = error;
    return true;
  }

  /** The node said anything else: this page is let in. */
  admitted(): void {
    this.#inARow = 0;
    this.standing = undefined;
  }
}

/** One live read, settled as refused: the state its component draws. */
export function failed(registration: Registration, error: unknown): void {
  registration.state = 'failed';
  registration.error = error;
  registration.notify();
}
