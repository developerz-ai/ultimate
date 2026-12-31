// A CDP-shaped browser with no browser behind it — the seam `driver-parity.test.ts` needs to run
// the SAME suite against the real driver's code path without Chrome.
//
// It exists for one reason, and it is the reason `mock.module('puppeteer-core')` is banned in this
// package: `mock.module` replaces a module for the whole run, `bun test` does not fully serialise
// test files, and a mock installed here has been observed leaking into a concurrently-running
// file's assertions. An INJECTED launcher is a value; a value cannot leak.
//
// Precedent: `packages/storage/src/driver-s3-fixture.ts` ships the same way.

import type { AxBySelector, FakeAxFrame } from './cdp-fake-a11y-fixture';
import { fakeAxSession } from './cdp-fake-a11y-fixture';
import type { FakeBrowserTarget } from './cdp-fake-target-fixture';
import { fakeBrowserTarget } from './cdp-fake-target-fixture';
import type {
  CdpBrowserSessionLike,
  CdpFrameLike,
  CompleteCdpBrowser,
  CompleteCdpPage,
  CompleteLauncher,
} from './cdp-port';
import { COLOR_SCHEME_FEATURE } from './color-scheme';
import { queryHtml } from './html-query';
import type { AxNode, ElementSnapshot, ScrapeCookie } from './target';

/** The selector inside `snapshotExpression()`'s `document.querySelectorAll("…")`. */
const selectorOf = (expression: string): string | undefined => {
  const match = /querySelectorAll\((".*?")\)/s.exec(expression);
  if (match?.[1] === undefined) return undefined;
  return JSON.parse(match[1]) as string;
};

/**
 * The selector inside `clearExpression()`'s `document.querySelector("…")`, READ rather than
 * imported. A clear is the one verb this port has no method for — it travels as an expression — so
 * a fake that recognised it by identity could not tell the page's document from a frame's, which
 * is precisely the divergence `driver-parity-frames.test.ts` needs it to expose.
 */
const clearedSelectorOf = (expression: string): string | undefined => {
  if (!expression.includes(".value = ''")) return undefined;
  const match = /querySelector\((".*?")\)/s.exec(expression);
  if (match?.[1] === undefined) return undefined;
  return JSON.parse(match[1]) as string;
};

/** The sessions a page keeps for as long as it is open: the one that hears its dialogs. */
export const PAGE_SESSIONS = 1;

export interface FakeCdpFrameInit {
  readonly url: string;
  readonly html: string;
  /** What the frame's accessibility tree answers, by selector — `accessibility` below, per frame. */
  readonly accessibility?: AxBySelector;
  /** A cross-site frame under site isolation: in `page.frames()`, absent from the page's tree. */
  readonly outOfProcess?: boolean;
}

export interface FakeCdpPageInit {
  readonly url: string;
  readonly html: string;
  /** Selectors a click navigates from, and where to. */
  readonly routes?: Readonly<Record<string, { readonly url: string; readonly html: string }>>;
  /**
   * Child frames by NAME, each its own document. A frame with its own markup is what makes a
   * frame verb aimed at the parent document visible — with `frames(): []` the whole frame half of
   * `cdp-target.ts` was unreachable from every test in the package.
   */
  readonly frames?: Readonly<Record<string, FakeCdpFrameInit>>;
  readonly cookies?: readonly ScrapeCookie[];
  /** What `setCookie()` rejects with for a cookie of this name — Chrome's `Invalid cookie fields`. */
  readonly refuseCookie?: (name: string) => unknown;
  readonly storage?: Readonly<Record<string, string>>;
  readonly userAgent?: string;
  /** Selectors whose element is covered at its centre — what only a layout engine can see. */
  readonly covered?: readonly string[];
  /**
   * What the accessibility tree answers, BY SELECTOR — the nodes `Accessibility.getPartialAXTree`
   * would compute for each match, in document order. Canned rather than derived from the markup,
   * deliberately: the point of this session is to exercise `cdp-a11y.ts`'s four protocol calls and
   * its parse, not to compute a role — the offline drivers' mapping is `html-a11y.ts`'s.
   */
  readonly accessibility?: Readonly<Record<string, readonly AxNode[]>>;
  /** `blob:` URL → its contents: what the page's own `fetch` of a script-made download reads. */
  readonly blobs?: Readonly<Record<string, string>>;
}

/** The addresses whose document has no storage in a real Chrome. */
const STORAGELESS_URL = /^(?:about|data|chrome-error):/;

/**
 * Runs a page expression where merely naming `localStorage` throws, as Chrome does on such a
 * document. The expression is RUN, not matched: whether it survives that throw is the question.
 */
const withoutStorage = (expression: string): unknown =>
  new Function('scope', `with (scope) { return ${expression}; }`)({
    get localStorage(): never {
      throw new DOMException('Access is denied for this document.', 'SecurityError');
    },
  });

type Handlers = Map<string, ((payload: unknown) => void)[]>;

export interface FakeCdpBrowser
  extends CompleteCdpBrowser,
    Pick<FakeBrowserTarget, 'emitTargetRequest' | 'emitDownload' | 'emitBrowser' | 'browserFetch'> {
  /** Fire a request event, as a real browser would when the page fetches a subresource. */
  emitRequest(url: string, resourceType: string): void;
  /**
   * Fire `pageerror` — the page threw and nothing caught it. `payload` is whatever the library
   * would hand a handler, `unknown` on purpose: a page can throw a string as easily as an `Error`,
   * and the target reads it defensively either way.
   */
  emitPageError(payload: unknown): void;
  /**
   * Fire any other page event the library has: `dialog`, `popup`, `error`. A dialog is told to the
   * protocol's sessions as well, after the library as Chrome does, with the document it is `from`.
   */
  emitPage(event: string, payload: unknown, from?: string): void;
  /** Tabs closed one by one, of a browser still open: this page's own `close()`. */
  readonly pageClosed: boolean;
  readonly aborted: readonly string[];
  readonly closed: boolean;
  /** What `page.setOfflineMode()` last set, so a test asserts on the CONDITION, not on a call. */
  readonly offline: boolean;
  /**
   * What `page.emulateMediaFeatures()` last set `prefers-color-scheme` to, for `offline`'s reason
   * — the condition the page is now in, never the fact that a method was called. `null` until
   * something sets one, which is the launcher's own default and not a value this fake invents.
   */
  readonly colorScheme: string | null;
  /**
   * Every keyboard event, in order — `down Meta`, `press K`, `up Meta` — so a test asserts on the
   * SEQUENCE a chord became: a modifier released before the key, or never released, is the defect.
   */
  readonly pressed: readonly string[];
  /** Every selector `page.focus()` was handed, in order. */
  readonly focused: readonly string[];
  /**
   * Every expression `page.evaluateOnNewDocument()` was handed, in order — the scripts a real
   * browser would run ahead of each document's own. Recorded, never executed: this fake has no JS
   * engine, and a test asserts on WHAT was prepared and that it was prepared before `goto`.
   */
  readonly prepared: readonly string[];
  /** How many raw CDP sessions were created and how many detached: past `PAGE_SESSIONS`, a leak. */
  readonly sessions: { readonly created: number; readonly detached: number };
}

/** A layout box every element gets, so the CDP path exercises the fields the fake target lacks. */
const boxed = (snapshot: ElementSnapshot, covered: boolean): ElementSnapshot => ({
  ...snapshot,
  box: { x: 10, y: 10, width: 100, height: 20 },
  hitTarget: !covered,
});

/**
 * ONE document — the page's, or a frame's. A browser gives every browsing context its own DOM, so
 * the fake gives every one its own typed values: a verb that reaches the wrong document then shows
 * up as text in the wrong place rather than as nothing at all.
 */
interface FakeDocument {
  html(): string;
  /** Typed text, keyed the way `keyOf` keys it offline: `#id` when there is one, else the selector. */
  readonly typed: Map<string, string>;
}

const keyFor = (selector: string, element: ElementSnapshot | undefined): string => {
  const id = element?.attrs['id'];
  return id === undefined ? selector : `#${id}`;
};

/** What the DOM would answer after a `type()`: the element, carrying whatever was typed into it. */
const withTyped = (
  document: FakeDocument,
  selector: string,
  elements: readonly ElementSnapshot[],
): readonly ElementSnapshot[] =>
  elements.map((element) => {
    const typed = document.typed.get(keyFor(selector, element));
    return typed === undefined ? element : { ...element, value: typed };
  });

export function fakeCdpBrowser(init: FakeCdpPageInit): FakeCdpBrowser {
  const handlers: Handlers = new Map();
  const aborted: string[] = [];
  let url = init.url;
  let html = init.html;
  let closed = false;
  let pageClosed = false;
  let offline = false;
  let colorScheme: string | null = null;
  const covered = new Set(init.covered ?? []);
  const storage: Record<string, string> = { ...init.storage };
  let cookies: readonly ScrapeCookie[] = init.cookies ?? [];
  const pressed: string[] = [];
  const focused: string[] = [];
  const prepared: string[] = [];
  const sessions = { created: 0, detached: 0 };
  const axBySelector = init.accessibility ?? {};
  const browserTarget = fakeBrowserTarget();

  const axFrames: readonly FakeAxFrame[] = Object.entries(init.frames ?? {}).map(
    ([name, frame]) => ({
      name,
      url: frame.url,
      accessibility: frame.accessibility ?? {},
      outOfProcess: frame.outOfProcess === true,
    }),
  );
  const sessionHandlers: Handlers = new Map();
  const cdpSession = (): CdpBrowserSessionLike =>
    fakeAxSession(
      axBySelector,
      () => url,
      axFrames,
      () => {
        sessions.detached += 1;
      },
      (event, handler) =>
        sessionHandlers.set(event, [...(sessionHandlers.get(event) ?? []), handler]),
    );

  const documentOf = (read: () => string): FakeDocument => ({ html: read, typed: new Map() });
  const pageDocument = documentOf(() => html);

  /** Every expression this package sends, answered against the document it was sent to. */
  const evaluateIn = async (target: FakeDocument, expression: string): Promise<unknown> => {
    const selector = selectorOf(expression);
    if (selector !== undefined) {
      const found = withTyped(target, selector, await queryHtml(target.html(), selector));
      return JSON.stringify(found.map((element) => boxed(element, covered.has(selector))));
    }
    const cleared = clearedSelectorOf(expression);
    if (cleared !== undefined) {
      const [first] = await queryHtml(target.html(), cleared);
      target.typed.set(keyFor(cleared, first), '');
      return undefined;
    }
    return undefined;
  };

  const typeIn = async (target: FakeDocument, selector: string, text: string): Promise<void> => {
    const [first] = await queryHtml(target.html(), selector);
    const key = keyFor(selector, first);
    target.typed.set(key, `${target.typed.get(key) ?? first?.value ?? ''}${text}`);
  };

  const selectIn = async (target: FakeDocument, selector: string, value: string): Promise<void> => {
    const [first] = await queryHtml(target.html(), selector);
    target.typed.set(keyFor(selector, first), value);
  };

  const children: readonly CdpFrameLike[] = Object.entries(init.frames ?? {}).map(
    ([name, frame]) => {
      const frameDocument = documentOf(() => frame.html);
      return {
        name: () => name,
        url: () => frame.url,
        content: () => Promise.resolve(frame.html),
        evaluate: (expression: string) => evaluateIn(frameDocument, expression),
        click: () => Promise.resolve(),
        type: (selector: string, text: string) => typeIn(frameDocument, selector, text),
        select: async (selector: string, ...values: string[]): Promise<string[]> => {
          await selectIn(frameDocument, selector, values[0] ?? '');
          return [...values];
        },
      };
    },
  );

  // The page's own document as a frame, the way puppeteer's `page.mainFrame()` is one.
  const mainFrame: CdpFrameLike = {
    name: () => '',
    url: () => url,
    content: () => Promise.resolve(html),
    evaluate: (expression: string) => evaluateIn(pageDocument, expression),
    click: () => Promise.resolve(),
    type: (selector: string, text: string) => typeIn(pageDocument, selector, text),
    select: async (selector: string, ...values: string[]): Promise<string[]> => {
      await selectIn(pageDocument, selector, values[0] ?? '');
      return [...values];
    },
  };

  const page: CompleteCdpPage = {
    url: () => url,
    goto: (next: string) => {
      url = next;
      // A navigation is a new document, so what was typed into the old one is gone. Keeping it
      // would let a stale value answer a query on a page that never had it.
      pageDocument.typed.clear();
      return Promise.resolve(undefined);
    },
    content: () => Promise.resolve(html),
    async evaluate(expression: string): Promise<unknown> {
      if (expression.includes('localStorage')) {
        if (STORAGELESS_URL.test(url)) return withoutStorage(expression);
        if (expression.includes('setItem')) return undefined;
        return JSON.stringify(storage);
      }
      if (expression.includes('navigator.userAgent')) return init.userAgent ?? 'fake-agent';
      const blob = /fetch\(("blob:[^"]*")\)/.exec(expression)?.[1];
      if (blob !== undefined) {
        const contents = init.blobs?.[JSON.parse(blob) as string];
        return contents === undefined ? undefined : btoa(contents);
      }
      return await evaluateIn(pageDocument, expression);
    },
    click: (selector: string) => {
      const route = init.routes?.[selector];
      if (route !== undefined) {
        url = route.url;
        html = route.html;
        pageDocument.typed.clear();
      }
      return Promise.resolve();
    },
    type: (selector: string, text: string) => typeIn(pageDocument, selector, text),
    select: async (selector: string, ...values: string[]): Promise<string[]> => {
      await selectIn(pageDocument, selector, values[0] ?? '');
      return [...values];
    },
    screenshot: () => Promise.resolve(new Uint8Array([1, 2, 3])),
    pdf: () => Promise.resolve(new Uint8Array([4, 5])),
    setRequestInterception: () => Promise.resolve(),
    keyboard: {
      down: (key: string) => {
        pressed.push(`down ${key}`);
        return Promise.resolve();
      },
      up: (key: string) => {
        pressed.push(`up ${key}`);
        return Promise.resolve();
      },
      press: (key: string) => {
        pressed.push(`press ${key}`);
        return Promise.resolve();
      },
    },
    focus: (selector: string) => {
      focused.push(selector);
      return Promise.resolve();
    },
    evaluateOnNewDocument: (expression: string) => {
      prepared.push(expression);
      return Promise.resolve(undefined);
    },
    createCDPSession: () => {
      sessions.created += 1;
      return Promise.resolve(cdpSession());
    },
    setOfflineMode: (enabled: boolean) => {
      offline = enabled;
      return Promise.resolve();
    },
    // CDP's own two rules, both of them. An EMPTY list is a RESET — measured on Chrome 150, after
    // `emulateMediaFeatures([])` the page answers exactly what an untouched one does — so it must
    // clear here rather than be ignored, or `'no-preference'` records the previous scheme forever.
    // And a non-empty list is read by NAME, never `features[0].value`: the port's shape is a list,
    // and a caller setting `prefers-reduced-motion` beside the scheme must not overwrite it.
    emulateMediaFeatures: (features: readonly { name: string; value: string }[]) => {
      if (features.length === 0) {
        colorScheme = null;
        return Promise.resolve();
      }
      const found = features.find((feature) => feature.name === COLOR_SCHEME_FEATURE);
      if (found !== undefined) colorScheme = found.value;
      return Promise.resolve();
    },
    on: (event: string, handler: (payload: unknown) => void) => {
      const listeners = handlers.get(event) ?? [];
      listeners.push(handler);
      handlers.set(event, listeners);
      return undefined;
    },
    listenerCount: (event: string) => handlers.get(event)?.length ?? 0,
    removeAllListeners: (event: string) => handlers.delete(event),
    // The MAIN frame first, then the children — puppeteer's own order, which a frame lookup and
    // the accessibility read's twin ordinal both have to survive.
    frames: (): readonly CdpFrameLike[] => [mainFrame, ...children],
    close: () => {
      closed = true;
      pageClosed = true;
      return Promise.resolve();
    },
  };

  return {
    newPage: () => Promise.resolve(page),
    target: () => browserTarget.target,
    emitTargetRequest: (...args) => browserTarget.emitTargetRequest(...args),
    emitDownload: (download) => browserTarget.emitDownload(download),
    emitBrowser: (event, payload) => browserTarget.emitBrowser(event, payload),
    browserFetch: browserTarget.browserFetch,
    cookies: () => Promise.resolve(cookies),
    // As a real jar does: one entry per name, domain and path, and a past `expires` removes it.
    setCookie: (...next: readonly unknown[]) => {
      for (const cookie of next as readonly ScrapeCookie[]) {
        const refused = init.refuseCookie?.(cookie.name);
        if (refused !== undefined) return Promise.reject(refused);
        const others = cookies.filter(
          (held) =>
            held.name !== cookie.name || held.domain !== cookie.domain || held.path !== cookie.path,
        );
        const gone = cookie.expires !== undefined && cookie.expires * 1_000 <= Date.now();
        cookies = gone ? others : [...others, cookie];
      }
      return Promise.resolve();
    },
    close: () => {
      closed = true;
      return Promise.resolve();
    },
    process: () => null,
    emitRequest(requestUrl: string, resourceType: string): void {
      for (const handler of handlers.get('request') ?? []) {
        handler({
          url: () => requestUrl,
          resourceType: () => resourceType,
          abort: () => {
            aborted.push(requestUrl);
            return Promise.resolve();
          },
          continue: () => Promise.resolve(),
        });
      }
    },
    emitPageError(payload: unknown): void {
      for (const handler of handlers.get('pageerror') ?? []) handler(payload);
    },
    emitPage(event: string, payload: unknown, from = url): void {
      for (const handler of handlers.get(event) ?? []) handler(payload);
      if (event !== 'dialog') return;
      for (const handler of sessionHandlers.get('Page.javascriptDialogOpening') ?? [])
        handler({ url: from });
    },
    get pageClosed(): boolean {
      return pageClosed;
    },
    aborted,
    get closed(): boolean {
      return closed;
    },
    get offline(): boolean {
      return offline;
    },
    get colorScheme(): string | null {
      return colorScheme;
    },
    pressed,
    focused,
    prepared,
    sessions,
  };
}

/** A launcher over `fakeCdpBrowser`, for `localBrowser({ launcher })` in a test. */
export function fakeCdpLauncher(init: FakeCdpPageInit): CompleteLauncher & {
  readonly browser: FakeCdpBrowser;
} {
  const browser = fakeCdpBrowser(init);
  return {
    browser,
    launch: () => Promise.resolve(browser),
    connect: () => Promise.resolve(browser),
  };
}
