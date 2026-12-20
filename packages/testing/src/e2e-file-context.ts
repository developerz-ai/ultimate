// Single responsibility: one browser context per e2e FILE. Files run in path order in one browser,
// so a context shared by all of them handed each the last one's cookies, sign-in, network switch,
// service workers and storage. At each file boundary the last file's context is disposed and a
// fresh one opened; the session's defaults wait for it, so the file's own `beforeAll` lands there.

import type { E2eBrowser } from './cdp-browser';
import { DEFAULT_CDP_TIMEOUT_MS, E2E_TAB_OPEN_MS } from './cdp-browser';
import type { E2eContext } from './cdp-e2e-context';
import { newBrowserContext } from './cdp-e2e-context';
import type { E2eTab } from './cdp-e2e-page';
import type { E2eSession } from './cdp-e2e-session';
import { sessionPortOf } from './cdp-ports';

/**
 * The longest one switch is designed to take: the dispose, the network put back, the create, the
 * tab (`E2E_TAB_OPEN_MS`) and the seeding cookie, each at the default per-call deadline.
 */
export const E2E_FILE_CONTEXT_MS = E2E_TAB_OPEN_MS + 4 * DEFAULT_CDP_TIMEOUT_MS;

/** What every new context needs before a test reads it: the preload seeds the detected zone. */
export type PrepareContext = (context: Pick<E2eSession, 'setCookie'>) => Promise<void>;

export interface FileContexts {
  /** The tab the file's tests drive; `undefined` before the first switch lands, or after one failed. */
  tab(): E2eTab | undefined;
  /**
   * Start a switch on `browser`. Synchronous: the session's defaults are pointed at it at once, so
   * a `newTab()` or `setCookie()` the file makes before its first test waits for the new context.
   */
  begin(browser: E2eBrowser): void;
  /** Wait for the switch in flight: its failure, or `undefined` once the file's tab is ready. */
  settled(): Promise<unknown>;
  /** The browser was replaced: its contexts went with it, and nothing is left to dispose. */
  forget(): void;
}

export function fileContexts(options: {
  readonly prepare?: PrepareContext | undefined;
  /** Told each time the file's tab changes, so the published `e2eBrowser().page` follows it. */
  readonly switched: () => void;
}): FileContexts {
  let context: E2eContext | undefined;
  let tab: E2eTab | undefined;
  let pending: Promise<unknown> = Promise.resolve(undefined);

  const open = async (
    browser: E2eBrowser,
    landed: { resolve(id: string | undefined): void },
  ): Promise<void> => {
    const previous = context;
    context = undefined;
    tab = undefined;
    // Its tabs, service workers and SharedWorker go with it: nothing of the last file stays running.
    if (previous !== undefined) await previous.close();
    // The switch is SESSION-wide: a context opened while it is cut would be born offline.
    await browser.session.offline(false);
    const next = await newBrowserContext(browser.session);
    context = next;
    // Its own tab and its own cookies go in by id, past the session's defaults — which are held
    // until the context is READY: a `beforeAll`'s `newTab()` released any earlier could navigate
    // before the zone cookie was in, and render its first page in the server's zone.
    const opened = await next.newTab();
    const port = sessionPortOf(browser.session, 'e2e file context');
    await options.prepare?.({
      setCookie: (url, name, value) => port.setCookieIn(next.id, url, name, value),
    });
    tab = opened;
    landed.resolve(next.id);
    options.switched();
  };

  return {
    tab: () => tab,
    begin(browser) {
      const landed = Promise.withResolvers<string | undefined>();
      sessionPortOf(browser.session, 'e2e file context').useContext(landed.promise);
      // After the one before it: a file with no tests is two boundaries back to back.
      pending = pending.then(() =>
        open(browser, landed).then(
          () => undefined,
          (error: unknown) => {
            landed.reject(error);
            return error;
          },
        ),
      );
    },
    settled: () => pending,
    forget() {
      context = undefined;
      tab = undefined;
      pending = Promise.resolve(undefined);
    },
  };
}
