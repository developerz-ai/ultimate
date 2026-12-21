// Which document the a11y audit reads: one the PAGE says has finished loading (`readyState` is
// `complete`), named by its live `location.href` and told apart from the next one by
// `performance.timeOrigin`, distinct per document. The tab's own settle step resolves at half its
// budget anyway, and the end-of-body check waits on nothing, so the audit asks the document itself.

import { CdpTimeoutError } from '@ultimat3/scraping/cdp';
import { navigatedAway } from './cdp-e2e-page';
import type { E2eBrowserPage } from './e2e-page';

/** One document as the page tells it. */
export interface DocumentState {
  readonly complete: boolean;
  readonly origin: number;
  readonly href: string;
}

/**
 * The longest one in-page wait lasts. Sliced, because a tab's per-call deadline is its own load
 * budget: one in-page wait of the whole budget would race that deadline and be reported as a
 * `Runtime.evaluate` that never answered rather than a page that never loaded.
 */
export const SETTLE_SLICE_MS = 1000;

/** Between two tries when the document committed under the wait: the new one has no context yet. */
const COMMIT_PAUSE_MS = 25;

const STATE = `{ complete: document.readyState === 'complete', origin: performance.timeOrigin, href: location.href }`;

/** The document's state now, synchronously: what a read is compared against when it ends. */
export const stateExpression = `(() => JSON.stringify(${STATE}))()`;

/**
 * The document's state once it has loaded — with `probe`'s answer, run in that same loaded
 * document, so settling costs no call of its own — or, once `ms` has passed, its state alone,
 * `complete: false`, which the caller never reads as loaded. Synchronous when already complete,
 * so a tab with scripting off still answers a finished page.
 */
export const settleExpression = (probe: string, ms: number): string => `(() => {
  const answer = () => {
    const state = ${STATE};
    return JSON.stringify(state.complete ? { ...state, probe: ${probe} } : state);
  };
  if (document.readyState === 'complete') return answer();
  return new Promise((resolve) => {
    // Whichever wins disarms the other, so a slow page's late load reruns no probe.
    let timer;
    const done = () => {
      clearTimeout(timer);
      removeEventListener('load', done);
      resolve(answer());
    };
    addEventListener('load', done, { once: true });
    timer = setTimeout(done, ${String(Math.max(0, Math.floor(ms)))});
  });
})()`;

/**
 * A url as a finding or a refusal tells it: no credentials, query or fragment. Those carry a
 * sign-in's code or token, and a cause is printed in CI logs; the path is what locates the page.
 * Any other scheme is told by its scheme alone: a `data:` url's "path" is the document itself.
 */
export const shownUrl = (href: string): string => {
  try {
    const url = new URL(href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return url.protocol;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return /^[a-z][a-z0-9+.-]*:/i.exec(href)?.[0] ?? '';
  }
};

const SILENT = Symbol('silent');

/** The page's answer, or `SILENT` once `ms` has passed: a call this side stops waiting on. */
const answerWithin = async <T>(answer: Promise<T>, ms: number): Promise<T | typeof SILENT> => {
  // The abandoned call may still reject later; that is no one's failure any more.
  answer.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silent = new Promise<typeof SILENT>((resolve) => {
    timer = setTimeout(() => resolve(SILENT), ms);
  });
  try {
    return await Promise.race([answer, silent]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * `answer`, or `X_CDP_TIMEOUT` naming `what` of `href` once `deadline` has passed: every read the
 * audit makes after the settle is bounded by the same deadline, so `check()` never outlives it.
 */
export const readWithin = async <T>(
  answer: Promise<T>,
  deadline: number,
  budgetMs: number,
  what: string,
  href: string,
): Promise<T> => {
  const raw = await answerWithin(answer, Math.max(0, deadline - performance.now()));
  // On the clock, not the race: an answer already in hand beats a zero-delay timer, and a read
  // made once the budget was spent would pass.
  if (raw === SILENT || performance.now() > deadline) {
    throw new CdpTimeoutError({
      method: `the a11y audit's ${what} of ${shownUrl(href)}`,
      timeoutMs: budgetMs,
    });
  }
  return raw;
};

const decode = (raw: unknown): unknown => {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

/**
 * The page's answer, or `undefined` for one that is not this shape — a port whose `evaluate` runs
 * no script, which cannot tell a loaded document from a loading one, as `probeFindings` reads it.
 */
export const documentState = (raw: unknown): DocumentState | undefined => {
  const decoded = decode(raw);
  if (typeof decoded !== 'object' || decoded === null) return undefined;
  const { complete, origin, href } = decoded as Record<string, unknown>;
  if (typeof complete !== 'boolean' || typeof origin !== 'number') return undefined;
  return { complete, origin, href: typeof href === 'string' ? href : '' };
};

/** Two reads of one document: neither replaced it, and it is still loaded. */
export const sameDocument = (
  before: DocumentState | undefined,
  after: DocumentState | undefined,
): boolean => before === undefined || (after?.complete === true && after.origin === before.origin);

/** A loaded document's state, and the probe's answer read in it. */
export interface SettledDocument {
  /** `undefined`: a port that cannot say — read as it is, with no identity to compare. */
  readonly state: DocumentState | undefined;
  readonly probe: unknown;
}

/**
 * Wait, inside `deadline`, for the document to finish loading, then run `probe` in it. A document
 * that commits under the wait is waited on in turn. Past the deadline: `X_CDP_TIMEOUT`, naming the
 * url — a page that never loaded is never audited, and never passed.
 */
export const settledDocument = async (
  page: E2eBrowserPage,
  probe: string,
  deadline: number,
  budgetMs: number,
): Promise<SettledDocument> => {
  let href = page.url();
  const refused = () =>
    new CdpTimeoutError({
      method: `the a11y audit's wait for ${shownUrl(href)} to finish loading (document.readyState === 'complete')`,
      timeoutMs: budgetMs,
    });
  for (;;) {
    const left = deadline - performance.now();
    if (left <= 0) throw refused();
    const slice = Math.min(SETTLE_SLICE_MS, left);
    let raw: unknown;
    try {
      // The slice bounds only the in-page wait for `load`; the answer has the audit's whole remaining
      // budget to come back, so a slow renderer answering a loaded page inside it is still read.
      raw = await answerWithin(page.evaluate(settleExpression(probe, slice)), left);
    } catch (error) {
      if (!navigatedAway(error)) throw error;
      await Bun.sleep(COMMIT_PAUSE_MS);
      continue;
    }
    if (raw === SILENT || performance.now() > deadline) throw refused();
    const state = documentState(raw);
    if (state === undefined) return { state, probe: raw };
    if (state.complete) return { state, probe: (decode(raw) as Record<string, unknown>)['probe'] };
    if (state.href !== '') href = state.href;
  }
};
