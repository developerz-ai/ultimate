// Single responsibility: the node's own line for an upgrade refused by origin. The page cannot say it
// (a browser hands a script no status for a failed upgrade), so with an `APP_URL` that is not where
// the pages are served every visitor's live reads stayed pending and nothing anywhere said why.

import { type Clock, logger, systemClock } from '@ultimat3/core';
import type { SocketOriginRefusedError } from './errors';

const WINDOW_MS = 60_000;
/**
 * Origins said per window. The header is the caller's, so a scanner that makes up a new one per dial
 * may not write a line per dial; past one, because it may not keep the app's own out of the log either.
 */
const MAX_SAID = 8;

/** Each origin once a minute, eight of them at most, with how many refusals went unsaid before it. */
export class OriginRefusals {
  readonly #clock: Pick<Clock, 'monotonic'>;
  /** By cause, which names the origin as a URL parser read it and nothing else the caller wrote. */
  readonly #said = new Set<string>();
  #since: number | undefined;
  #unsaid = 0;

  constructor(clock: Pick<Clock, 'monotonic'> = systemClock) {
    this.#clock = clock;
  }

  refused(error: SocketOriginRefusedError): void {
    const now = this.#clock.monotonic();
    if (this.#since === undefined || now - this.#since >= WINDOW_MS) {
      this.#since = now;
      this.#said.clear();
    }
    if (this.#said.has(error.cause) || this.#said.size >= MAX_SAID) {
      this.#unsaid += 1;
      return;
    }
    this.#said.add(error.cause);
    logger.warn('sync.origin_refused', {
      code: error.code,
      cause: error.cause,
      fix: error.fix,
      unsaid: this.#unsaid,
    });
    this.#unsaid = 0;
  }
}

const perNode = new WeakMap<object, OriginRefusals>();

/**
 * The refusals of one node, by an object it holds for life (its accept budget): the upgrade's
 * dependencies are handed over per request, as `failuresOf` says of the authenticator.
 */
export function originRefusalsOf(node: object): OriginRefusals {
  const known = perNode.get(node);
  if (known !== undefined) return known;
  const made = new OriginRefusals();
  perNode.set(node, made);
  return made;
}
