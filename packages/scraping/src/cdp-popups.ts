// `page.popup()`. One rule: it answers the tabs its page opened since the page's last trigger, a click,
// a key or a navigation, in the order they OPENED, each once. One that closed is not among them.

import type { SleepClock } from '@ultimat3/core';
import type { CdpPageLike } from './cdp-port';
import type { TabBook } from './cdp-tab-book';
import { deadline } from './clock';
import { popupTimeout } from './error-throws-tabs';
import type { PopupOptions } from './target';

const POLL_MS = 50;

/**
 * The next of them, or `X_SCRAPE_TIMEOUT`. One still loading is waited for while there is time, and
 * then the first that has a page is the answer: a tab whose address answers 204 never gets one. A
 * call keeps to the trigger it was made after: a click while it waits does not hide the tab it is for.
 * That click's own tab is an answer as well: waiting first and clicking then is how it is often written.
 */
export async function nextPopup(
  tabs: TabBook,
  page: CdpPageLike,
  clock: SleepClock,
  { timeoutMs, signal }: PopupOptions,
): Promise<CdpPageLike> {
  const budget = deadline(clock, timeoutMs, 'page.popup()');
  const since = tabs.markOf(page);
  for (;;) {
    // Before a tab is taken: one that a stopped run is handed is a tab nobody reads or closes.
    signal?.throwIfAborted();
    const late = budget.expired();
    const opened = tabs.openedBy(page, since);
    const tab = late ? opened.find((each) => each.page !== undefined) : opened[0];
    if (tab?.page !== undefined) {
      tab.taken = true;
      return tab.page;
    }
    if (late) throw popupTimeout(timeoutMs, page.url());
    await clock.sleep(Math.min(POLL_MS, budget.remainingMs()), signal);
  }
}
