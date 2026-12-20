// `PageLike` over a browser page. The adapter itself: `@ultimat3/testing` declares the surface an
// e2e test drives and `@ultimat3/scraping` owns the only driver that can drive one, and neither
// may import the other — so the join is here, in the one package allowed to know about both.

import { finiteCount } from '@ultimat3/core';
import type { AxTreeNode } from './ax-node';
import type { E2eConsoleMessage } from './e2e-console';
import { evaluateClosure } from './e2e-evaluate';
import { e2eLocator } from './e2e-locator';
import { bindPagePort } from './e2e-page-input';
import type { E2eSelection } from './e2e-selection';
import { callBudget, waitForServiceWorker } from './e2e-service-worker';
import type { LocatorLike, PageLike } from './test-types';

/**
 * What this adapter needs of a browser: four required members, every one of them on `ScrapePage`.
 * Declared structurally rather than as `ScrapePage` so a test can stand one up in six lines — the
 * same bargain `cdp-port.ts` makes about puppeteer, one layer up.
 */
export interface E2eBrowserPage {
  url(): string;
  goto(url: string, options?: { readonly timeout?: number | undefined }): Promise<unknown>;
  evaluate(expression: string): Promise<unknown>;
  click(selector: string): Promise<void>;
  /**
   * The browser's own network condition, which `E2eFixtures.offline()`/`online()` forward to.
   * `ScrapePage` has it (`page-over-target.ts`), over `CdpPageLike.setOfflineMode` — checked when
   * the session opens (scraping's `cdp-complete.ts`).
   *
   * OPTIONAL here for the reason the four above are structural: this port is the shape of somebody
   * ELSE's object, and requiring it would cost every six-line double a type error for a capability
   * a test that never goes offline does not need. Absent, `e2e-driver.ts` refuses by name — a coded
   * refusal, never a silent no-op, because an `offline()` that did nothing would let the app's
   * ONLINE page pass an offline test.
   */
  offline?(enabled: boolean): Promise<void>;
  /**
   * The document's full accessibility tree, as the browser computed it for a screen reader. A node
   * `request.describe` picks is answered with its bounded `outerHTML` and which of
   * `request.selectors` it matches — one round trip per such node, never per node of the tree.
   * OPTIONAL as `offline` is, and for its reason; absent, every `e2eTest` refuses by name
   * (`e2e-a11y-run.ts`) rather than passing a page nothing audited.
   */
  accessibilityTree?(request: AxTreeRequest): Promise<readonly AxTreeNode[]>;
  /**
   * A real key press at the focused element, or a chord (`Shift+Tab`, `Control+k`): what
   * `pressKey(page, key)` forwards to. OPTIONAL as `offline` is; absent, `pressKey` refuses by name.
   */
  press?(key: string): Promise<void>;
  /**
   * The window (`Emulation.setDeviceMetricsOverride` on a CDP tab), from the next layout: `width`
   * and `height` in screen px, `zoom` as a person's browser zoom — 2 lays a 1280 px window out at
   * 640 CSS px with twice the pixels, the 200% check. Not a phone: no touch, no mobile viewport.
   * What `setViewport(page, size)` forwards to. OPTIONAL as `offline` is; absent, it refuses.
   */
  viewport?(size: TabViewport): Promise<void>;
  /**
   * Every console line and uncaught exception the page has printed since `clearConsole()` (or since
   * this port was built), in order: what `consoleMessages(page)` reads. OPTIONAL as `offline` is;
   * absent, it refuses by name.
   */
  consoleMessages?(): readonly E2eConsoleMessage[];
  /** Forget the console held so far: the e2e driver calls it as each test starts. */
  clearConsole?(): void;
}

/** A tab's window: screen px, and the browser zoom it is read at (1 when left out). */
export interface TabViewport {
  readonly width: number;
  readonly height: number;
  readonly zoom?: number | undefined;
}

/** What the audit asks of one tree read: which nodes to describe, and the selectors to test. */
export interface AxTreeRequest {
  readonly describe: (node: AxTreeNode) => boolean;
  readonly selectors: readonly string[];
  /** Aborted once the audit stops waiting on this read: no further call is issued for it. */
  readonly signal?: AbortSignal | undefined;
}

export interface E2ePageOptions {
  readonly page: E2eBrowserPage;
  /** Every `goto('/feed')` in an e2e suite is app-relative; this is what makes one absolute. */
  readonly baseUrl: string;
  /** Per-navigation deadline, handed to the driver rather than enforced here. */
  readonly timeoutMs?: number | undefined;
  /**
   * How long `waitForServiceWorker()` waits before refusing, the handover reload included. Bounded
   * IN THE PAGE. One test raises its own with `waitForServiceWorker({ timeoutMs })`.
   */
  readonly serviceWorkerTimeoutMs?: number | undefined;
  /**
   * Run after every navigation this adapter makes has settled — `goto`, `reload`, `gotoStreamed`.
   * The e2e driver's accessibility audit (`e2e-driver.ts`); a rejection fails the navigation.
   */
  readonly afterNavigate?: (() => Promise<void>) | undefined;
}

/** Named once, so both refusals below name the call an app's test preload actually makes. */
const SUBJECT = 'installE2eDriver';

export const DEFAULT_E2E_TIMEOUT_MS = 30_000;
export const DEFAULT_SERVICE_WORKER_TIMEOUT_MS = 10_000;

/** Every in-page expression here answers JSON text, for the reason `cdp-snapshot.ts` states. */
const readField = (raw: unknown, key: string): unknown => {
  const decoded = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  return typeof decoded === 'object' && decoded !== null
    ? (decoded as Record<string, unknown>)[key]
    : undefined;
};

const TITLE = '(() => JSON.stringify({ title: document.title }))()';

/**
 * Where the server's SECOND flush begins: every hole a streamed page reveals is written as one
 * chunk opening with this tag (`revealChunk` in `@ultimat3/render`'s `render-stream.ts`, which the
 * barrel does not export). Everything before it is the first flush — the head and the shell.
 */
export const REVEAL_MARK = '<template data-x-hole=';

/**
 * How long the reader waits for the rest of a flush that arrived in pieces. One server flush is
 * ONE `enqueue`, but the transport may hand it to the page as several chunks — a read of the first
 * network chunk alone cut the shell mid-tag and failed `toContain` on a header it really sent.
 * A pause this long ends the read when no hole has been revealed; a reveal ends it at once.
 */
export const FLUSH_IDLE_MS = 250;

/**
 * The first flush, read by a `fetch` INSIDE the page after the navigation, because neither
 * `ScrapePage` nor `CdpPageLike` exposes a response body — puppeteer's `page.on('response')` is
 * not on the port and adding it would be an edit to `@ultimat3/scraping`.
 *
 * The cost, stated rather than hidden: this is a SECOND request to the same route, so what it
 * measures is that route's streaming behaviour and not the byte-for-byte first chunk the open
 * document received. It runs in the page, so it carries the page's cookies and its origin — a
 * `fetch` from the test process would carry neither. Chunks are joined until the first reveal
 * (cut there) or a pause of `FLUSH_IDLE_MS`, and the reader is then CANCELLED: a streamed response
 * nobody pulls stays open until its last hole fills, holding one of the page's six connections to
 * its origin for the rest of the test.
 */
const firstFlushExpression = (url: string): string =>
  `(() => fetch(${JSON.stringify(url)}, { credentials: 'same-origin' })
    .then((response) => {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const mark = ${JSON.stringify(REVEAL_MARK)};
      let html = '';
      const finish = () => {
        reader.cancel().catch(() => {});
        const cut = html.indexOf(mark);
        return JSON.stringify({ html: cut === -1 ? html : html.slice(0, cut) });
      };
      const pull = (first) => {
        const read = reader.read();
        const next = first ? read : Promise.race([
          read,
          new Promise((resolve) => setTimeout(() => resolve(null), ${FLUSH_IDLE_MS})),
        ]);
        return next.then((chunk) => {
          if (chunk === null || chunk.done) return finish();
          html += decoder.decode(chunk.value, { stream: true });
          return html.includes(mark) ? finish() : pull(false);
        });
      };
      return pull(true);
    }))()`;

/**
 * The adapter. Every member re-reads the live page: a `PageLike` handed to a test outlives every
 * navigation the test makes, so nothing here may capture a URL, a document or an element.
 */
export function e2ePage(options: E2ePageOptions): PageLike {
  const page = options.page;
  // Both are screened HERE, at construction, and not where they land: `timeout` is handed to a
  // driver that reads it as a deadline, and `swTimeout` is INTERPOLATED into the in-page source,
  // where `setTimeout(fn, NaN)` is `setTimeout(fn, 0)` — so a NaN budget makes every
  // `waitForServiceWorker()` refuse a worker that really did take control. A misdiagnosis reported
  // as a test failure is worse than the failure. Floor 0, because a driver reads `timeout: 0` as
  // "no deadline" and that is a value an app is entitled to declare.
  const timeout = finiteCount(SUBJECT, 'timeoutMs', options.timeoutMs ?? DEFAULT_E2E_TIMEOUT_MS);
  const swTimeout = finiteCount(
    SUBJECT,
    'serviceWorkerTimeoutMs',
    options.serviceWorkerTimeoutMs ?? DEFAULT_SERVICE_WORKER_TIMEOUT_MS,
  );
  const absolute = (url: string): string => new URL(url, options.baseUrl).toString();
  const locate = (selection: E2eSelection): LocatorLike => e2eLocator(page, selection);
  const settled = async (navigation: Promise<unknown>): Promise<unknown> => {
    const answer = await navigation;
    await options.afterNavigate?.();
    return answer;
  };

  const adapted: PageLike = {
    url: () => page.url(),
    goto: (url) => settled(page.goto(absolute(url), { timeout })),
    // The page's OWN url, re-read at call time: a reload of the url the adapter was built with
    // would navigate away from wherever the test had got to.
    reload: () => settled(page.goto(page.url(), { timeout })),
    title: async () => {
      const title = readField(await page.evaluate(TITLE), 'title');
      return typeof title === 'string' ? title : '';
    },
    gotoStreamed: async (url) => {
      const target = absolute(url);
      await settled(page.goto(target, { timeout }));
      const html = readField(await page.evaluate(firstFlushExpression(target)), 'html');
      return { html: typeof html === 'string' ? html : '' };
    },
    // The handover is `e2e-service-worker.ts`'s: an unclaimed first page is reloaded once (#678).
    waitForServiceWorker: async (waitOptions) =>
      waitForServiceWorker({
        page,
        timeoutMs: callBudget(swTimeout, waitOptions?.timeoutMs),
        navigationTimeoutMs: timeout,
      }),
    evaluate: <T>(fn: () => T): Promise<T> => evaluateClosure(page, fn) as unknown as Promise<T>,
    locator: (selector) => locate({ kind: 'css', selector, first: false }),
    getByRole: (role, roleOptions) =>
      locate({
        kind: 'role',
        role,
        first: false,
        ...(roleOptions?.name === undefined ? {} : { name: roleOptions.name }),
        ...(roleOptions?.level === undefined ? {} : { level: roleOptions.level }),
      }),
    getByText: (text) => locate({ kind: 'text', text, first: false }),
  };
  bindPagePort(adapted, page);
  return adapted;
}
