// The node refusing the PAGE rather than one read: its session, said on a socket it then closes
// (`sync-upgrade.ts`). Believed after a few dials in a row, because a token may be mid-refresh — and
// then for good: redialling a session that is gone kept every live read on its skeleton for ever.

import type { Registration } from './live-rows';

const DIALS = 3;

/** The default reporter: `console.error`, never core's `logger` — that writes `process.stderr`. */
export const reportToConsole = (error: unknown): void => {
  console.error(error);
};

export class RefusedDials {
  /** The refusal that stands: nothing dials until the page has a reason to ask again. */
  standing: unknown;
  /** The open socket's, until it closes. */
  #heard: unknown;
  #inARow = 0;
  #said = false;

  heard(error: unknown): void {
    this.#heard = error;
  }

  /** The socket closed. `true` when it was one refusal too many. */
  closed(): boolean {
    this.#inARow = this.#heard === undefined ? 0 : this.#inARow + 1;
    if (this.#inARow >= DIALS) this.standing = this.#heard;
    this.#heard = undefined;
    if (this.#inARow === 0) this.#said = false;
    return this.standing !== undefined;
  }

  /** Whether this refusal is news: a tab that comes back asks again, and is not a second line. */
  news(): boolean {
    const first = !this.#said;
    this.#said = true;
    return first;
  }
}

/** One live read, settled as refused: the state its component draws. */
export function failed(registration: Registration, error: unknown): void {
  registration.state = 'failed';
  registration.error = error;
  registration.notify();
}
