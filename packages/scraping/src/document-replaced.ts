// The gap between two documents. A click that submits a form replaces the page, and a read already
// on its way to the old document is answered by nobody: the library rejects it although the browser
// is fine. A READ sent again reaches the document that replaced it; an act is never sent twice.

import { isUltimateError, renderThrowable, type SleepClock } from '@ultimat3/core';
import { deadline } from './clock';
import { ScrapeError } from './errors';

/** What a browser library says when the document went away under a call. Lowercase, as compared. */
const REPLACED_SIGNS: readonly string[] = [
  'execution context was destroyed',
  'cannot find context with specified id',
  'inspected target navigated or closed',
];

/** Said of a FRAME its parent dropped or loaded again. Of the page itself it means the tab is gone. */
const FRAME_REPLACED_SIGNS: readonly string[] = [
  'attempted to use detached frame',
  'execution context is not available in detached frame',
];

/** Whether the library's own failure is a document replaced under the call, never a dead browser. */
export const saysDocumentReplaced = (thrown: unknown, inFrame: boolean): boolean => {
  const text = renderThrowable(thrown).toLowerCase();
  const signs = inFrame ? [...REPLACED_SIGNS, ...FRAME_REPLACED_SIGNS] : REPLACED_SIGNS;
  return signs.some((sign) => text.includes(sign));
};

/**
 * The page navigated while `what` ran. The CODE is the one this failure has always carried, and
 * `meta.documentReplaced` is what tells it from a browser that went away.
 */
export const documentReplaced = (what: string, url: string, thrown: unknown): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_BROWSER_UNREACHABLE',
    cause: `the page navigated while ${what} was running, so the document it ran in is gone (now at ${url || 'about:blank'}): ${renderThrowable(thrown)}`,
    fix: "await page.waitFor('<a selector of the page it leads to>')   // before the call: a read is repeated on the new page by itself, an evaluate() or an act is not, because it may have run",
    meta: { driver: what, documentReplaced: true },
  });

export const isDocumentReplaced = (thrown: unknown): boolean =>
  isUltimateError(thrown) && thrown.meta?.['documentReplaced'] === true;

/** How often a read asks again while the next document is on its way. */
const REREAD_MS = 50;

export interface RereadInit {
  readonly clock: SleepClock;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

/**
 * A READ, asked again while the page is between two documents. `read` must resolve its target each
 * time: a frame of the old document is not the one to ask twice. Out of budget it is the last
 * failure that is thrown.
 */
export async function reread<T>(init: RereadInit, read: () => Promise<T>): Promise<T> {
  const budget = deadline(init.clock, init.timeoutMs, 'a page read');
  for (let asked = 1; ; asked += 1) {
    try {
      return await read();
    } catch (thrown) {
      // The second ask is always made: the next document is there by the time the old one says no.
      if (!isDocumentReplaced(thrown) || (asked > 1 && budget.expired())) throw thrown;
    }
    if (asked > 1) {
      await init.clock.sleep(Math.min(REREAD_MS, budget.remainingMs()), init.signal);
    }
  }
}
