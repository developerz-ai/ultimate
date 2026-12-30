// When the page `Page.navigate` was asked for is there. `Page.loadEventFired` names no document, and
// the page being left may be owed one still, which then comes after the send. What names a navigation
// is its loader: `Page.frameStartedNavigating` and the reply give it, a redirect keeps it, and the
// document committed for it carries it (Chrome 159).

import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { CdpCallFailedError } from '@ultimat3/scraping/cdp';

export interface NavigationInput {
  readonly connection: CdpConnection;
  readonly sessionId: string;
  readonly url: string;
  /** Milliseconds of the whole wait that are left, asked again for each load. */
  readonly left: () => number;
}

/**
 * Sends the navigation and waits for a load of its document, or of one that document moved on to: a
 * page that leaves while it loads never fires its own. `false`: the wait is over and that document
 * never came. A Chrome that names no loader cannot say so, and answers `true`.
 */
export async function navigated(input: NavigationInput): Promise<boolean> {
  const { connection, sessionId, url, left } = input;
  const href = URL.canParse(url) ? new URL(url).href : url;
  let ours: unknown;
  let arrived = false;
  const stops = [
    connection.on('Page.frameStartedNavigating', (event, from) => {
      if (from === sessionId && event['url'] === href) ours = event['loaderId'];
    }),
    connection.on('Page.frameNavigated', (event, from) => {
      const frame = event['frame'] as { parentId?: unknown; loaderId?: unknown } | undefined;
      if (from !== sessionId || frame === undefined || frame.parentId !== undefined) return;
      if (ours !== undefined && frame.loaderId === ours) arrived = true;
    }),
  ];
  const loads = async (): Promise<boolean> => {
    while (await connection.once('Page.loadEventFired', sessionId, left())) {
      if (arrived) return true;
    }
    return arrived || ours === undefined;
  };
  // Up BEFORE the send, and the reply raced rather than awaited: Chrome drops it when the navigation
  // swaps the render process (`@ultimat3/testing`'s `cdp-e2e-page.ts` measured it).
  const loaded = loads();
  const answered = connection.send('Page.navigate', { url }, sessionId).then(
    ({ result }) => {
      const failed = result?.['errorText'];
      if (typeof failed === 'string' && failed !== '') {
        throw new CdpCallFailedError({ method: `Page.navigate to ${url}`, detail: failed });
      }
      // Left out for a move within the document (`#section`), which loads nothing.
      if (result?.['loaderId'] === undefined) return true;
      ours = result['loaderId'];
      return loaded;
    },
    () => loaded,
  );
  try {
    return await Promise.race([loaded, answered]);
  } finally {
    for (const stop of stops) stop();
  }
}
