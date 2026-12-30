// The tabs a page opened, held until the run asks for one. The library says `popup` on the OPENER,
// for `window.open`, a `target="_blank"` link and one with `rel="noopener"` alike.

import type { SleepClock } from '@ultimat3/core';
import type { CdpPageLike } from './cdp-port';
import { type SiteTab, type TabBook, targetIdOf } from './cdp-tab-book';
import { deadline } from './clock';
import { popupTimeout } from './error-throws-tabs';

/** Tabs held for a run that never asks: the site chooses how many it opens. The oldest is let go. */
export const MAX_HELD_POPUPS = 8;

const POLL_MS = 50;

export interface PopupQueue {
  /** A TRIGGER happened, a click, a key or a navigation: a tab opened before it answers no later ask. */
  mark(): void;
  /**
   * The FIRST tab opened since the last trigger and not handed out yet, or `X_SCRAPE_TIMEOUT`. One
   * that opened earlier and is still loading is waited for as long as there is time. After that the
   * first there is: a tab whose address answers 204 stays open and is never told of.
   */
  next(timeoutMs: number, url: string, signal?: AbortSignal): Promise<OpenedTab>;
}

export interface OpenedTab {
  readonly page: CdpPageLike;
  /** Its record, when the browser says which tab it is. */
  readonly tab: SiteTab | undefined;
}

/** A tab the library told of. It is told once the document is there, so when it OPENED is asked. */
interface HeldTab extends OpenedTab {
  readonly opened: number;
}

const asPage = (payload: unknown): CdpPageLike | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const page = payload as Partial<CdpPageLike>;
  return typeof page.goto === 'function' && typeof page.on === 'function'
    ? (payload as CdpPageLike)
    : undefined;
};

export function popupQueue(page: CdpPageLike, clock: SleepClock, tabs: TabBook): PopupQueue {
  /** Told of, in that order; `known` once the browser said which tab each is. */
  const held: { readonly popup: CdpPageLike; known?: HeldTab }[] = [];
  page.on('popup', (payload) => {
    const popup = asPage(payload);
    if (popup === undefined) return;
    const arrived = tabs.tick();
    const entry: (typeof held)[number] = { popup };
    held.push(entry);
    if (held.length > MAX_HELD_POPUPS) held.shift();
    void targetIdOf(popup).then((id) => {
      const tab = tabs.told(id, popup);
      entry.known = { page: popup, tab, opened: tab?.born ?? arrived };
    });
  });
  /** The first of those there are, unless `patient` and one that opened before it may still come. */
  const take = (patient: boolean): HeldTab | undefined => {
    const since = tabs.markOf(page);
    if (patient && held.some((each) => each.known === undefined)) return undefined;
    // One of an earlier trigger was slow to load and is told of only now.
    const [first] = held
      .flatMap(({ known }) => (known !== undefined && known.opened > since ? [known] : []))
      .sort((a, b) => a.opened - b.opened);
    if (first === undefined) return undefined;
    if (patient && first.tab !== undefined && tabs.waitsForEarlier(first.tab, since)) {
      return undefined;
    }
    held.splice(
      held.findIndex((each) => each.known === first),
      1,
    );
    return first;
  };
  return {
    mark(): void {
      held.length = 0;
    },
    async next(timeoutMs, url, signal): Promise<OpenedTab> {
      const budget = deadline(clock, timeoutMs, 'page.popup()');
      for (;;) {
        const last = budget.expired();
        const opened = take(!last);
        if (opened !== undefined) return opened;
        if (last) throw popupTimeout(timeoutMs, url);
        await clock.sleep(Math.min(POLL_MS, budget.remainingMs()), signal);
      }
    },
  };
}
