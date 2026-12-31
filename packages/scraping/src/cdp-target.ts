// `ScrapeTarget` over a real browser, through the structural CDP port. Everything driver-specific
// in this package lives here and in `driver-cdp.ts`; the vocabulary above it does not change.

import { isUltimateError } from '@ultimat3/core';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import { parse, t } from '@ultimat3/schema';
import { browserRecord } from './browser-record';
import { axNodesFor } from './cdp-a11y';
import { frameDocument } from './cdp-a11y-frame';
import type { CdpArmInit, CdpWatchInit } from './cdp-arm';
import { arm, armBrowser } from './cdp-arm';
import { completeSession } from './cdp-complete';
import type { DialogAnswerer } from './cdp-dialogs';
import { dialogAnswerer } from './cdp-dialogs';
import type { DownloadCatcher } from './cdp-download';
import { downloadCatcher } from './cdp-download';
import { nextPopup } from './cdp-popups';
import type {
  CdpBrowserLike,
  CdpFrameLike,
  CdpPageLike,
  CompleteCdpBrowser,
  CompleteCdpPage,
} from './cdp-port';
import {
  clearExpression,
  focusExpression,
  parseSnapshots,
  snapshotExpression,
} from './cdp-snapshot';
import { type TabBook, tabBook } from './cdp-tab-book';
import { type ColorScheme, colorSchemeFeatures } from './color-scheme';
import { ownSite } from './dialogs';
import { documentReplaced, saysDocumentReplaced } from './document-replaced';
import { browserUnreachable, pageCrashed } from './error-throws';
import { parseKeyChord } from './key-chord';
import { printOptionsOf } from './pdf-print';
import type { ConsoleLine, NetworkEntry, NetworkRing, PageError } from './rings';
import { boundedRing } from './rings';
import type { SessionSnapshot } from './session-state';
import type {
  AxNode,
  CaptureOptions,
  FrameRef,
  GotoOptions,
  PdfOptions,
  ScrapeCookie,
  ScrapeDownloadFile,
  ScrapeTarget,
} from './target';
import { untilStopped } from './until-stopped';

export const CDP_DRIVER = 'puppeteer';

// `.min(0)` for the same reason `cdp-snapshot.ts` needs it: a cookie's value is legitimately the
// empty string (a cleared session cookie), and so is its name (`Set-Cookie: =v`, which Chrome keeps
// and reports). Refusing one would refuse the whole jar.
const anyString = t.string.min(0);

const cookieSchema = t.array(
  t.object({
    name: anyString,
    value: anyString,
    domain: anyString,
    path: anyString,
    httpOnly: t.boolean,
    secure: t.boolean,
  }),
) as unknown as StandardSchemaV1<unknown, ScrapeCookie[]>;

/**
 * The failures `guard()` must NOT re-label: `X_VALIDATION_FAILED`, because a SECOND attempt
 * reaches the identical answer — never because the error looked coded. The browser ANSWERED, and
 * the answer did not match the shape this driver reads it with; the page is what it is, and
 * attempt five reads the same DOM.
 *
 * It was re-labelled `X_SCRAPE_BROWSER_UNREACHABLE`, which `errors.ts` registers `retryable`, so it
 * spent the whole retry policy — five browser launches, five arrivals at a login — while telling
 * the operator the browser went away about a browser that was answering perfectly.
 * `X_SCRAPE_FRAME_OUT_OF_PROCESS` passes too, for the same reason: site isolation laid the page out
 * that way, and attempt five lays it out the same. `X_NOT_IMPLEMENTED` sat here until 2026-11-15,
 * for refusals of a launcher missing a method; that is now checked when the session opens
 * (`cdp-complete.ts`), so nothing here raises it.
 *
 * Every OTHER coded error stays wrapped, deliberately. `thrown instanceof UltimateError` is the
 * naive version of this check and it is wrong: an `X_SCRAPE_TIMEOUT` raised while the socket was
 * already dead would then arrive unwrapped, and "the browser went away mid-run" is the frame that
 * makes a disconnect legible — which is the whole reason this wrapper exists.
 *
 * The half this package cannot close: the code belongs to `@ultimat3/schema` and is NOT
 * classified, so `classifyThrown` reads them as unclassified and the job's attempt
 * count still governs. Passing them through stops the wrong TITLE and the false `retryable`
 * claim; making them terminal is a `registerErrorRetry` beside the code that declares it.
 *
 * `isUltimateError`, not `instanceof`: the brand survives a duplicated module instance.
 */
const PASSED_THROUGH_CODES: ReadonlySet<string> = new Set([
  'X_VALIDATION_FAILED',
  'X_SCRAPE_FRAME_OUT_OF_PROCESS',
]);

const isStructuralRefusal = (thrown: unknown): boolean =>
  isUltimateError(thrown) && PASSED_THROUGH_CODES.has(thrown.code);

/**
 * Serialized page data as a JavaScript literal safe to embed in an `evaluate()` expression.
 * JSON's own escaping leaves `<` and the two line separators raw. Escape them as a source text
 * guarantee; the escapes decode back to the same characters on the page.
 */
const escapedLiteral = (text: string): string =>
  text.replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');

/**
 * Whether a page has no `localStorage`: Chrome's own error page, `about:blank`, a `data:` page, a
 * document its site sandboxed. Merely naming it THROWS there, and a throw out of the page reads
 * here as a browser that went away. Caught in the page, so a browser that is gone still fails.
 */
const NO_STORAGE = '(() => { try { return localStorage === null; } catch { return true; } })()';

/**
 * `ringCapacity` was declared here, exported, read three lines into `cdpTarget` — and passed by
 * NOBODY: `driver-cdp.ts` constructs without it and no `BrowserOptions` or `ScrapeDefinition`
 * field reaches it, so an app could not set it at any distance. Deleted rather than threaded, the
 * same call `CaptureOptions.timeoutMs` got: wiring it through only the CDP driver would give one
 * of three drivers a bound the other two ignore, which is precisely the divergence
 * `driver-parity.test.ts` exists to refuse. `DEFAULT_RING_CAPACITY` is the one bound.
 */
/**
 * The verbs that start a download or open a tab: a click, a key, a navigation. Each one marks the
 * tab book, so `download()` and `popup()` answer what THIS trigger produced. A read never marks, nor does `evaluate` — a `document.title` read between a click and
 * its `download()` would otherwise drop the click's file.
 */
const TRIGGER_VERBS: ReadonlySet<string> = new Set(['click', 'press', 'goto']);

export interface CdpTargetInit extends CdpArmInit {
  /** Told of every top-level document any tab loads: `CdpWatchInit.onDocument`. */
  readonly onDocument?: CdpWatchInit['onDocument'];
  /** The exit's own user and password: `CdpWatchInit.proxyAuth`. */
  readonly proxyAuth?: CdpWatchInit['proxyAuth'];
  /**
   * Any launcher's page and browser — checked here, before anything is armed, for every verb the
   * target forwards to (`cdp-complete.ts`): a missing one is `X_SCRAPE_LAUNCHER_INCOMPLETE` now,
   * never a refusal at the call.
   */
  readonly page: CdpPageLike;
  readonly browser: CdpBrowserLike;
  /**
   * Why the session was ended from OUTSIDE the call, if it was — the fired wedge guard's reason.
   * A thunk, because the guard is built after the target. Read before a failure is re-labelled:
   * the fire closes the socket, so a call pending on it rejects, and that rejection is the fire's
   * consequence. Labelled `X_SCRAPE_BROWSER_UNREACHABLE` it hides the cause and its fix.
   */
  readonly ended?: (() => unknown) | undefined;
  /** `BrowserOptions.maxDownloadBytes`: the cap on a file `download()` buffers. */
  readonly maxDownloadBytes?: number | undefined;
}

type CompleteInit = Omit<CdpTargetInit, 'page' | 'browser'> & {
  readonly page: CompleteCdpPage;
  readonly browser: CompleteCdpBrowser;
};

/** What every tab of one session shares: the browser is one, and so is what it did. */
interface SharedByTabs {
  readonly network: NetworkRing;
  readonly downloads: DownloadCatcher;
  readonly dialogs: DialogAnswerer;
  readonly tabs: TabBook;
}

export async function cdpTarget(given: CdpTargetInit): Promise<ScrapeTarget> {
  // First, before a listener or an interception is armed on a page that cannot serve the target.
  const init = { ...given, ...completeSession(CDP_DRIVER, given.browser, given.page) };
  const network = boundedRing<NetworkEntry>();
  const dialogs = dialogAnswerer(init.clock, CDP_DRIVER);
  await dialogs.arm(init.page);
  const { page, clock } = init;
  const tabs = tabBook(page);
  const downloads = downloadCatcher({ page, clock, tabs, maxBytes: init.maxDownloadBytes });
  const target = await tabTarget(init, { network, downloads, dialogs, tabs });
  const watch = { answer: dialogs.answer, tabs };
  await downloads.arm(await armBrowser(init, network, downloads.capture, watch));
  return target;
}

/** One tab: the page the session opened, or one a site opened from it (`popup()`). */
async function tabTarget(init: CompleteInit, shared: SharedByTabs): Promise<ScrapeTarget> {
  const { network, downloads, dialogs, tabs } = shared;
  const console_ = boundedRing<ConsoleLine>();
  const pageErrors = boundedRing<PageError>();
  const crashed: { value: string | undefined } = { value: undefined };
  await arm(init, { network, console: console_, pageErrors, crashed });
  const site = ownSite(() => init.page.url());
  let pendingStorage: SessionSnapshot | undefined;

  const originOf = (url: string): string => {
    try {
      return new URL(url).origin;
    } catch {
      return '';
    }
  };

  /**
   * `localStorage` is PER ORIGIN, and `restore()` runs before the first navigation — on
   * `about:blank`, an opaque origin with no storage to write to. So the storage half waits for the
   * navigation that reaches the origin the session belongs to, and lands there.
   *
   * The origin has to MATCH: applying it to whatever page loaded first would write the site's
   * bearer token — `session-state.ts` says this is where most sites keep it — into a different
   * site's storage. A session whose origin is never visited simply keeps its storage, which is
   * the same answer a browser gives. So does one whose origin answered with a sandboxed document:
   * that page has no storage, and the next one may.
   */
  const applyPendingStorage = async (): Promise<void> => {
    const pending = pendingStorage;
    if (pending === undefined) return;
    if (originOf(init.page.url()) !== pending.origin || pending.origin === '') return;
    pendingStorage = undefined;
    // PAIRS, never an object literal: `{"__proto__": "…"}` in the page sets the literal's
    // prototype and files no key, so a token stored under that legal name was never restored.
    // The pairs are the site's text, escaped before they become source code.
    const pairs = escapedLiteral(JSON.stringify(Object.entries(pending.storage)));
    const written = await init.page.evaluate(
      `(() => { if (${NO_STORAGE}) return false; for (const [key, value] of ${pairs}) localStorage.setItem(key, value); return true; })()`,
    );
    if (written === false) pendingStorage = pending;
  };

  const live = (): void => {
    if (crashed.value !== undefined) throw pageCrashed(init.page.url());
  };

  const guard = async <T>(what: string, run: () => Promise<T>, inFrame = false): Promise<T> => {
    live();
    // Before the act, so a download it starts is stamped after this mark (`cdp-download.ts`).
    if (TRIGGER_VERBS.has(what)) {
      tabs.mark(init.page);
      downloads.mark(init.page);
    }
    // A tab the site opened is in front from then on, and Chrome delivers no click to the one
    // behind it: the next `click()` on the opener hung until the watchdog ended the run.
    await tabs.toFront(init.page);
    try {
      return await run();
    } catch (thrown) {
      const ended = init.ended?.();
      if (ended !== undefined) throw ended;
      live();
      if (isStructuralRefusal(thrown)) throw thrown;
      // Between two documents nobody answers, and the browser is fine: `page-over-target.ts` asks
      // a read again on this, and a caller of `evaluate()` is told what happened.
      if (saysDocumentReplaced(thrown, inFrame)) {
        throw documentReplaced(`${CDP_DRIVER} ${what}`, init.page.url(), thrown);
      }
      throw browserUnreachable(`${CDP_DRIVER} ${what}`, thrown);
    }
  };
  const frameGuard = <T>(what: string, run: () => Promise<T>): Promise<T> => guard(what, run, true);

  // The parent's, with every verb that addresses a DOCUMENT re-pointed at the frame's — the
  // spread is why each of those must be listed, or it silently acts on the parent.
  const frameTarget = (frame: CdpFrameLike, parent: ScrapeTarget): ScrapeTarget => ({
    ...parent,
    url: () => frame.url(),
    content: () => frameGuard('content', () => frame.content()),
    query: (selector, options) =>
      frameGuard('query', async () =>
        parseSnapshots(await frame.evaluate(snapshotExpression(selector, options))),
      ),
    click: (selector) => frameGuard('click', () => frame.click(selector)),
    type: (selector, text) => frameGuard('type', () => frame.type(selector, text)),
    // Listed even though `type` above already covers the pair a `fill` performs: `clear` is the
    // one verb with no port method, so it is the one an author of a new frame verb forgets. It was
    // forgotten — the spread handed the frame the PAGE's closure, so `frame.fill()` emptied the
    // parent document's same-named field and merely APPENDED to the frame's, which is how an
    // iframe'd login submits `oldUserNEWUSER` and passes its own offline test doing it.
    clear: (selector) =>
      frameGuard('clear', async () => {
        await frame.evaluate(clearExpression(selector));
      }),
    select: (selector, values) =>
      frameGuard('select', async () => {
        await frame.select(selector, ...values);
      }),
    evaluate: (expression) => frameGuard('evaluate', () => frame.evaluate(expression)),
    // The PAGE's, listed rather than inherited so the next reader sees it was decided: a browser
    // has one keyboard, and the focused element — set with the frame's own `focus` below — is what
    // routes the chord into the frame's document.
    press: (chord) => parent.press(chord),
    frames: () => Promise.resolve([]),
    focus: (selector) =>
      frameGuard('focus', async () => {
        await frame.evaluate(focusExpression(selector));
      }),
    // The FRAME's document, through the page's own session: `Accessibility.getPartialAXTree` is
    // addressed by node, and `cdp-a11y-frame.ts` finds the frame's document node to scope the
    // query to. Twins — same name, same URL — are told apart by their place in the library's list.
    accessibility: (selector, max) =>
      frameGuard('accessibility', async () => {
        const twins = init.page
          .frames()
          .filter((other) => other.name() === frame.name() && other.url() === frame.url());
        const address = { name: frame.name(), url: frame.url(), ordinal: twins.indexOf(frame) };
        const session = await init.page.createCDPSession();
        try {
          return await axNodesFor(session, selector, max, frameDocument(CDP_DRIVER, address));
        } finally {
          await session.detach();
        }
      }),
  });

  const target: ScrapeTarget = {
    driver: CDP_DRIVER,
    console: console_,
    network,
    // Shared with every frame target below, through the spread: an exception is the PAGE's, and a
    // per-frame ring would hide a throw from an iframe behind whichever handle the caller held.
    pageErrors,
    dialogs: dialogs.ring,
    answerDialogs(answers): void {
      site.chosen();
      dialogs.choose(answers, site.now);
    },
    url: () => init.page.url(),
    goto: (url: string, options: GotoOptions) =>
      untilStopped(
        () =>
          guard('goto', () =>
            site.going(async () => {
              await init.page.goto(url, { timeout: options.timeoutMs });
              await applyPendingStorage();
            }),
          ),
        options.signal,
      ),
    content: () => guard('content', () => init.page.content()),
    query: (selector, options) =>
      guard('query', async () =>
        parseSnapshots(await init.page.evaluate(snapshotExpression(selector, options))),
      ),
    click: (selector) => guard('click', () => init.page.click(selector)),
    type: (selector, text) => guard('type', () => init.page.type(selector, text)),
    clear: (selector) =>
      guard('clear', async () => {
        await init.page.evaluate(clearExpression(selector));
      }),
    select: (selector, values) =>
      guard('select', async () => {
        await init.page.select(selector, ...values);
      }),
    evaluate: (expression) => guard('evaluate', () => init.page.evaluate(expression)),
    // `async`, and the parse OUTSIDE `guard()`: the chord is the caller's literal, not the
    // browser's answer, so a bad one is `X_SCRAPE_KEY_INVALID` and never re-labelled "the browser
    // went away" — and it is parsed before the keyboard is touched, because a refusal halfway
    // through the sequence below would leave a modifier held for every later verb on this page.
    press: async (chord: string): Promise<void> => {
      const { modifiers, key } = parseKeyChord(chord);
      await guard('press', async () => {
        const keyboard = init.page.keyboard;
        // Down in the order written, the key, then up in REVERSE — the order a hand releases
        // them, and the order the browser's own `press` with modifiers performs. `.call`-free:
        // `keyboard` is read as an object and its methods are called through it.
        for (const modifier of modifiers) await keyboard.down(modifier);
        try {
          await keyboard.press(key);
        } finally {
          for (const modifier of [...modifiers].reverse()) await keyboard.up(modifier);
        }
      });
    },
    focus: (selector: string): Promise<void> =>
      guard('focus', async () => {
        await init.page.focus(selector);
      }),
    accessibility: (selector: string, max: number): Promise<readonly AxNode[]> =>
      guard('accessibility', async () => {
        const session = await init.page.createCDPSession();
        try {
          return await axNodesFor(session, selector, max);
        } finally {
          await session.detach();
        }
      }),
    setOfflineMode: (enabled: boolean): Promise<void> =>
      guard('setOfflineMode', async () => {
        await init.page.setOfflineMode(enabled);
      }),
    setColorScheme: (scheme: ColorScheme): Promise<void> =>
      guard('setColorScheme', async () => {
        await init.page.emulateMediaFeatures(colorSchemeFeatures(scheme));
      }),
    prepare: (expression: string): Promise<void> =>
      guard('prepare', async () => {
        await init.page.evaluateOnNewDocument(expression);
      }),
    screenshot: (options: CaptureOptions) =>
      guard('screenshot', async () => {
        // `fullPage` is OMITTED when a clip is given rather than sent as `false`: the two are
        // exclusive at the library too, and some builds refuse the pair on truthiness while others
        // resolve it silently. Sending only what was asked for is the request neither can misread.
        const shot = await init.page.screenshot(
          options.clip === undefined
            ? { fullPage: options.fullPage === true }
            : { clip: options.clip },
        );
        // Some builds answer base64 text, some answer bytes. `atob` is the one decoder both a
        // browser and Bun agree on, and it keeps this file free of a Buffer import.
        return typeof shot === 'string'
          ? Uint8Array.from(atob(shot), (character) => character.charCodeAt(0))
          : shot;
      }),
    pdf: (options: PdfOptions) => guard('pdf', () => init.page.pdf(printOptionsOf(options))),
    cookies: () => guard('cookies', async () => parse(cookieSchema, await init.browser.cookies())),
    // OUTSIDE `guard()`, after `live()`: the wait ends in `X_SCRAPE_DOWNLOAD_TIMEOUT`, a refusal
    // about the trigger and not about the browser, which `guard()` would re-label unreachable.
    // `async`, so a crashed page REJECTS rather than throwing past a caller's `.catch()`.
    download: async (options): Promise<ScrapeDownloadFile> => {
      live();
      return await downloads.next(init.page, options.timeoutMs, init.page.url(), options.signal);
    },
    // The wait OUTSIDE `guard()`, for `download`'s reason. The tab gets this session's rules, rings
    // and answers, and is checked for every verb like the first one.
    popup: async (options): Promise<ScrapeTarget> => {
      live();
      const opened = await nextPopup(tabs, init.page, init.clock, options);
      return await guard('popup', async () => {
        const { page } = completeSession(CDP_DRIVER, init.browser, opened);
        return await tabTarget({ ...init, page }, shared);
      });
    },
    frames: () =>
      guard('frames', () =>
        Promise.resolve(
          init.page.frames().map(
            (frame): FrameRef => ({
              name: frame.name(),
              url: frame.url(),
              target: frameTarget(frame, target),
            }),
          ),
        ),
      ),
    session: () =>
      guard('session', async () => {
        // `null` from a page that has no storage. The cookies and the client are the BROWSER's, so
        // the HTTP leg is served whatever page is open.
        const storage = await init.page.evaluate(
          `${NO_STORAGE} ? null : JSON.stringify(Object.fromEntries(Object.entries(localStorage)))`,
        );
        const agent = await init.page.evaluate('navigator.userAgent');
        const jar = parse(cookieSchema, await init.browser.cookies());
        return {
          cookies: jar,
          headers: {},
          // `browserRecord` and not `t.record()`: a page may legitimately hold a key called
          // `constructor`, and the schema refuses that name outright — see `browser-record.ts`.
          storage: browserRecord(JSON.parse(typeof storage === 'string' ? storage : '{}')),
          userAgent: typeof agent === 'string' ? agent : '',
          // The origin whose storage this is, so none where there was none to read.
          origin: storage === null ? '' : originOf(init.page.url()),
        };
      }),
    restore: (session: SessionSnapshot) =>
      guard('restore', async () => {
        // Two halves, because they belong to two different moments: cookies are the browser's and
        // can be put back now, storage is an ORIGIN's and cannot exist until one is loaded.
        if (session.cookies.length > 0) {
          await init.browser.setCookie(...session.cookies);
        }
        pendingStorage = Object.keys(session.storage).length > 0 ? session : undefined;
        await applyPendingStorage();
      }),
    close: async (): Promise<void> => {
      await init.page.close();
    },
  };
  return target;
}
