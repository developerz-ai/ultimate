// Single responsibility: the node's own line for an upgrade refused by origin. The page cannot say it
// (a browser hands a script no status for a failed upgrade), so with an `APP_URL` that is not where
// the pages are served every visitor's live reads stayed pending and nothing anywhere said why.

import { type Clock, logger, systemClock } from '@ultimat3/core';
import type { SocketOriginRefusedError } from './errors';
import type { Rng } from './thundering-herd';

const WINDOW_MS = 60_000;
/**
 * Origins said per window. The header is the caller's, so a scanner that makes up a new one per dial
 * may not write a line per dial; past one, because it may not keep the app's own out of the log either.
 */
const MAX_SAID = 8;
/** Origins kept that a full window had no line for. */
const MAX_UNHEARD = 64;

/**
 * Each origin once a minute, eight of them at most, with how many refusals went unsaid before it.
 *
 * The app's own pages dial again and again, a made-up origin once. So of those a full window had no line
 * for a sample is kept, and one line of every later window is for an origin that comes back: however
 * long the scan goes on, the app's own gets its turn.
 */
export class OriginRefusals {
  readonly #clock: Pick<Clock, 'monotonic'>;
  readonly #rng: Rng;
  /** By cause, which names the origin as a URL parser read it and nothing else the caller wrote. */
  readonly #said = new Set<string>();
  /** From the windows before this one. */
  #unheard = new Set<string>();
  /** Of this one: each refusal past the last line is as likely to be in it as any other. */
  #sample: string[] = [];
  #passed = 0;
  #since: number | undefined;
  #unsaid = 0;

  constructor(clock: Pick<Clock, 'monotonic'> = systemClock, rng: Rng = Math.random) {
    this.#clock = clock;
    this.#rng = rng;
  }

  refused(error: SocketOriginRefusedError): void {
    const now = this.#clock.monotonic();
    if (this.#since === undefined || now - this.#since >= WINDOW_MS) this.#open(now);
    const { cause } = error;
    const back = this.#unheard.has(cause);
    const lines = this.#unheard.size > 0 && !back ? MAX_SAID - 1 : MAX_SAID;
    if (this.#said.has(cause) || this.#said.size >= lines) {
      this.#unsaid += 1;
      if (!this.#said.has(cause)) this.#keep(cause);
      return;
    }
    this.#said.add(cause);
    this.#unheard.delete(cause);
    logger.warn('sync.origin_refused', {
      code: error.code,
      cause,
      fix: error.fix,
      unsaid: this.#unsaid,
    });
    this.#unsaid = 0;
  }

  /** A new minute. Those it takes over are as many as before: which ones give way is drawn. */
  #open(now: number): void {
    this.#since = now;
    this.#said.clear();
    const kept = [...new Set([...this.#unheard, ...this.#sample])];
    while (kept.length > MAX_UNHEARD) kept.splice(Math.floor(this.#rng() * kept.length), 1);
    this.#unheard = new Set(kept);
    this.#sample = [];
    this.#passed = 0;
  }

  #keep(cause: string): void {
    this.#passed += 1;
    if (this.#sample.length < MAX_UNHEARD) {
      this.#sample.push(cause);
      return;
    }
    const at = Math.floor(this.#rng() * this.#passed);
    if (at < MAX_UNHEARD) this.#sample[at] = cause;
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
