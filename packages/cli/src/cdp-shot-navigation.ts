// When the page `Page.navigate` was asked for is there: a document this navigation committed has
// loaded, or its reply says it stayed in the document there was. `Page.loadEventFired` names no
// document, and the page being left may be owed one still. The loader names the navigation: the reply
// and `Page.frameStartedNavigating` give it, and its document carries it, redirects or not.

import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { CdpCallFailedError } from '@ultimat3/scraping/cdp';

export interface NavigationInput {
  readonly connection: CdpConnection;
  readonly sessionId: string;
  readonly url: string;
  /** Milliseconds of the whole wait that are left. */
  readonly left: () => number;
}

const LOAD = 'Page.loadEventFired';

/**
 * Sends the navigation and waits for its document. `false`: the wait is over, or the connection, and
 * that document never came. A page that leaves while it loads never fires its own load, so any load
 * behind its commit counts.
 */
export async function navigated(input: NavigationInput): Promise<boolean> {
  const { connection, sessionId, url, left } = input;
  const href = URL.canParse(url) ? new URL(url).href : url;
  /** Its loader, and that of any frame told to load the same address: only the main one commits. */
  const ours = new Set<unknown>();
  /** The main frame since the send, in order: the loader of each document it showed, and each load. */
  const seen: unknown[] = [];
  const there = Promise.withResolvers<true>();
  const arrived = (): boolean => {
    const committed = seen.findIndex((loader) => ours.has(loader));
    return committed !== -1 && seen.includes(LOAD, committed);
  };
  const stops = [
    connection.on('Page.frameStartedNavigating', (event, from) => {
      if (from === sessionId && event['url'] === href) ours.add(event['loaderId']);
    }),
    connection.on('Page.frameNavigated', (event, from) => {
      const frame = event['frame'] as { parentId?: unknown; loaderId?: unknown } | undefined;
      if (from === sessionId && frame?.parentId === undefined) seen.push(frame?.loaderId);
    }),
    connection.on(LOAD, (_event, from) => {
      if (from !== sessionId) return;
      seen.push(LOAD);
      if (arrived()) there.resolve(true);
    }),
  ];
  const answered = async (): Promise<boolean> => {
    // Chrome drops the reply when the navigation swaps the render process (`@ultimat3/testing`'s
    // `cdp-e2e-page.ts` measured it): the start has named it by then, and `there` ends the wait.
    const reply = await connection
      .send('Page.navigate', { url }, sessionId, left())
      .catch(() => undefined);
    const failed = reply?.result?.['errorText'];
    if (typeof failed === 'string' && failed !== '') {
      throw new CdpCallFailedError({ method: `Page.navigate to ${url}`, detail: failed });
    }
    // Left out for a move within the document (`#section`), which loads nothing.
    const named = reply?.result?.['loaderId'];
    if (reply !== undefined && named === undefined) return true;
    if (named !== undefined) ours.add(named);
    while (!arrived()) if (!(await connection.once(LOAD, sessionId, left()))) return arrived();
    return true;
  };
  try {
    return await Promise.race([there.promise, answered()]);
  } finally {
    for (const stop of stops) stop();
  }
}
