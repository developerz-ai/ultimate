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
    const done = () => resolve(answer());
    addEventListener('load', done, { once: true });
    setTimeout(done, ${String(Math.max(0, Math.floor(ms)))});
  });
})()`;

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
  for (;;) {
    const left = deadline - performance.now();
    if (left <= 0) {
      throw new CdpTimeoutError({
        method: `the a11y audit's wait for ${href} to finish loading (document.readyState === 'complete')`,
        timeoutMs: budgetMs,
      });
    }
    let raw: unknown;
    try {
      raw = await page.evaluate(settleExpression(probe, Math.min(SETTLE_SLICE_MS, left)));
    } catch (error) {
      if (!navigatedAway(error)) throw error;
      await Bun.sleep(COMMIT_PAUSE_MS);
      continue;
    }
    const state = documentState(raw);
    if (state === undefined) return { state, probe: raw };
    if (state.complete) return { state, probe: (decode(raw) as Record<string, unknown>)['probe'] };
    if (state.href !== '') href = state.href;
  }
};
