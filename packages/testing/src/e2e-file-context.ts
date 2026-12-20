// Single responsibility: one browser context per e2e FILE. Files run in path order in one browser,
// so a context shared by all of them handed each the last one's cookies, sign-in, network switch,
// service workers and storage. At each file boundary the last file's context is disposed and a
// fresh one opened; the session's defaults wait for it, so the file's own `beforeAll` lands there.

import { CdpCallFailedError } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import { DEFAULT_CDP_TIMEOUT_MS, E2E_TAB_OPEN_MS } from './cdp-browser';
import type { E2eContext } from './cdp-e2e-context';
import { newBrowserContext } from './cdp-e2e-context';
import type { E2eTab } from './cdp-e2e-page';
import type { E2eSession } from './cdp-e2e-session';
import { sessionPortOf } from './cdp-ports';

/**
 * What one switch is designed to take: the dispose, the network put back, the create, the tab
 * (`E2E_TAB_OPEN_MS`) and the seeding cookie, each at the default per-call deadline. An ESTIMATE,
 * not a bound: putting the network back is free on a clean network and one call per open target
 * after a file that cut it, then a confirmation up to the load budget — a file that left several
 * tabs or workers offline can outlast it, and the hook sized on it then fails at Bun's deadline.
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

/** One switch: the browser it opens on, and every caller's landing it settles. */
interface Switch {
  readonly browser: E2eBrowser;
  readonly landed: { resolve(id: string | undefined): void; reject(error: unknown): void }[];
  /** `forget()` moves this on: a switch of a replaced browser writes nothing of the new one's. */
  readonly generation: number;
  started: boolean;
}

/** What a switch of a browser `forget()` dropped answers each caller still waiting on it. */
const replaced = (): CdpCallFailedError =>
  new CdpCallFailedError({
    method: 'Target.createBrowserContext',
    detail: 'the browser was replaced before this file’s context opened; the next test relaunches',
  });

export function fileContexts(options: {
  readonly prepare?: PrepareContext | undefined;
  /** Told each time the file's tab changes, so the published `e2eBrowser().page` follows it. */
  readonly switched: () => void;
}): FileContexts {
  let context: E2eContext | undefined;
  let tab: E2eTab | undefined;
  let pending: Promise<unknown> = Promise.resolve(undefined);
  // The switch queued behind the running one, not started yet: a later boundary joins it.
  let queued: Switch | undefined;
  let generation = 0;

  const open = async (job: Switch): Promise<void> => {
    const current = (): void => {
      if (job.generation !== generation) throw replaced();
    };
    current();
    const { browser } = job;
    const previous = context;
    context = undefined;
    tab = undefined;
    // Its tabs, service workers and SharedWorker go with it: nothing of the last file stays running.
    if (previous !== undefined) await previous.close();
    // The switch is SESSION-wide: a context opened while it is cut would be born offline.
    await browser.session.offline(false);
    const next = await newBrowserContext(browser.session);
    current();
    context = next;
    // Its own tab and its own cookies go in by id, past the session's defaults — which are held
    // until the context is READY: a `beforeAll`'s `newTab()` released any earlier could navigate
    // before the zone cookie was in, and render its first page in the server's zone.
    const opened = await next.newTab();
    const port = sessionPortOf(browser.session, 'e2e file context');
    await options.prepare?.({
      setCookie: (url, name, value) => port.setCookieIn(next.id, url, name, value),
    });
    current();
    tab = opened;
    for (const landed of job.landed) landed.resolve(next.id);
    options.switched();
  };

  return {
    tab: () => tab,
    begin(browser) {
      const landed = Promise.withResolvers<string | undefined>();
      sessionPortOf(browser.session, 'e2e file context').useContext(landed.promise);
      // A file with no tests is two boundaries back to back: one not yet started is joined, so a
      // run of empty files costs one switch, never one each — and teardown waits for at most two.
      if (queued !== undefined && !queued.started && queued.browser === browser) {
        queued.landed.push(landed);
        return;
      }
      const job: Switch = { browser, landed: [landed], generation, started: false };
      queued = job;
      // After the one before it: never two switches of one browser interleaved.
      pending = pending.then(() => {
        job.started = true;
        if (queued === job) queued = undefined;
        return open(job).then(
          () => undefined,
          (error: unknown) => {
            for (const waiting of job.landed) waiting.reject(error);
            return error;
          },
        );
      });
    },
    settled: () => pending,
    forget() {
      generation += 1;
      queued = undefined;
      context = undefined;
      tab = undefined;
      pending = Promise.resolve(undefined);
    },
  };
}
