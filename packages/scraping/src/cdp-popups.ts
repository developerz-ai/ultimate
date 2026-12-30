// The tabs a page opened, held until the run asks for one. The library says `popup` on the OPENER,
// for `window.open`, a `target="_blank"` link and one with `rel="noopener"` alike.

import type { SleepClock } from '@ultimat3/core';
import type { CdpPageLike } from './cdp-port';
import { deadline } from './clock';
import { popupTimeout } from './error-throws-tabs';

/** Tabs held for a run that never asks: the site chooses how many it opens. The oldest is let go. */
export const MAX_HELD_POPUPS = 8;

const POLL_MS = 50;

export interface PopupQueue {
  /** A TRIGGER happened, a click, a key or a navigation: a tab opened before it answers no later ask. */
  mark(): void;
  /** The FIRST tab opened since the last trigger and not handed out yet, or `X_SCRAPE_TIMEOUT`. */
  next(timeoutMs: number, url: string, signal?: AbortSignal): Promise<CdpPageLike>;
}

const asPage = (payload: unknown): CdpPageLike | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const page = payload as Partial<CdpPageLike>;
  return typeof page.goto === 'function' && typeof page.on === 'function'
    ? (payload as CdpPageLike)
    : undefined;
};

export function popupQueue(page: CdpPageLike, clock: SleepClock): PopupQueue {
  const held: CdpPageLike[] = [];
  page.on('popup', (payload) => {
    const popup = asPage(payload);
    if (popup === undefined) return;
    held.push(popup);
    if (held.length > MAX_HELD_POPUPS) held.shift();
  });
  return {
    mark(): void {
      held.length = 0;
    },
    async next(timeoutMs, url, signal): Promise<CdpPageLike> {
      const budget = deadline(clock, timeoutMs, 'page.popup()');
      for (;;) {
        const popup = held.shift();
        if (popup !== undefined) return popup;
        if (budget.expired()) throw popupTimeout(timeoutMs, url);
        await clock.sleep(Math.min(POLL_MS, budget.remainingMs()), signal);
      }
    },
  };
}
