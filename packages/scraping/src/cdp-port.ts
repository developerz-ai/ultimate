// The browser library's shape, declared STRUCTURALLY and imported from nowhere.
//
// `puppeteer-core` is the intended implementation and `docs/idea/18-build-vs-wrap.md` permits it
// at exactly this seam — a driver/transport boundary, never the vocabulary. Declaring the port
// instead of importing the types is what keeps that promise mechanical rather than aspirational:
// nothing in `@ultimat3/scraping` can name a `Page`, an `ElementHandle` or a `CDPSession`, so a
// puppeteer type cannot reach `ScrapePage` even by accident, and this package takes no runtime
// dependency at all. The app passes its own `puppeteer` in — the same way `s3Driver({ client })`
// takes a `S3ClientLike` rather than importing a cloud SDK.
//
// Verified against puppeteer-core 25.8.0 on Bun 1.3.14 (both `launch` and
// `connect({ browserWSEndpoint })`, headless Chrome 150): the WebSocket upgrade Playwright's
// `connectOverCDP` cannot do under Bun works here, which is why this is the intended library.
// Since #1410 neither DRIVER rides Bun's WebSocket client: `localBrowser` always asks `launch` for
// `pipe: true`, set after the caller's options; `remoteBrowser` hands `connect` `{ transport }`
// (`cdp-socket.ts`), never `browserWSEndpoint`, and refuses an option naming another connection.
// A launcher wrapping `puppeteer.connect` passes the options through. The raw `cdpConnect`
// (`cdp-connection.ts`) is not a driver here and still dials Bun's `WebSocket`.

/**
 * The library's screenshot options, restated here rather than shared with `CaptureClip`.
 *
 * This file is the shape of somebody ELSE's object, and importing this package's own vocabulary
 * into it would make a puppeteer call signature depend on a scraping type — the direction this
 * seam exists to forbid. The two shapes are structurally identical, so a `CaptureClip` passes
 * where this is expected and no cast is needed anywhere.
 */
export interface CdpScreenshotOptions {
  readonly fullPage?: boolean;
  /** CSS pixels, page coordinates. Set INSTEAD of `fullPage`, never beside it. */
  readonly clip?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

/**
 * Puppeteer's `PDFOptions`, the part this package sends — restated for the screenshot options'
 * reason. Lengths are CSS length strings (`'210mm'`); `format` is the library's own capitalised
 * spelling (`'A4'`, `'Letter'`), which every version since 1.x accepts.
 */
export interface CdpPdfOptions {
  readonly format?: string;
  readonly width?: string;
  readonly height?: string;
  readonly margin?: {
    readonly top?: string;
    readonly right?: string;
    readonly bottom?: string;
    readonly left?: string;
  };
  readonly printBackground?: boolean;
  readonly preferCSSPageSize?: boolean;
  readonly displayHeaderFooter?: boolean;
  readonly headerTemplate?: string;
  readonly footerTemplate?: string;
}

export interface CdpRequestLike {
  url(): string;
  resourceType(): string;
  /**
   * OPTIONAL, and read defensively: this is the shape of somebody else's event payload, so a
   * launcher that predates the method (or a provider SDK that never had it) still satisfies the
   * port and its requests are recorded as `GET` rather than crashing the interception handler.
   */
  method?(): string;
  abort(): Promise<void>;
  continue(): Promise<void>;
}

/**
 * The page's keyboard — `page.keyboard` under puppeteer, a PROPERTY and not a method, which is why
 * it is declared as one. `key` stays a bare `string`: the library's `KeyInput` union is its own
 * vocabulary, and a launcher whose union is wider or narrower must still satisfy the port. The
 * chord grammar is checked in `key-chord.ts` before any of these is called.
 */
export interface CdpKeyboardLike {
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
  press(key: string): Promise<void>;
}

/**
 * A raw protocol session — `page.createCDPSession()` under puppeteer. `method` and `params` are
 * the wire's own shapes, restated as `string` and a plain record: the library's typed command map
 * is the library's, and naming it here would make this file depend on somebody else's protocol
 * tables. Every answer is `unknown` and is parsed by the caller (`cdp-a11y.ts`), never cast.
 */
export interface CdpSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach(): Promise<void>;
}

export interface CdpPageLike {
  url(): string;
  goto(url: string, options?: { readonly timeout?: number }): Promise<unknown>;
  content(): Promise<string>;
  /** The string form. Every read this package makes is an expression, never a closure. */
  evaluate(expression: string): Promise<unknown>;
  click(selector: string): Promise<void>;
  type(selector: string, text: string): Promise<void>;
  select(selector: string, ...values: string[]): Promise<string[]>;
  screenshot(options: CdpScreenshotOptions): Promise<Uint8Array | string>;
  pdf(options?: CdpPdfOptions): Promise<Uint8Array>;
  setRequestInterception(enabled: boolean): Promise<void>;
  /**
   * The browser's own network condition — `Network.emulateNetworkConditions` under CDP.
   *
   * OPTIONAL in this type, because this file is the shape of somebody ELSE's object and a provider
   * SDK or an older launcher must still satisfy it. Optional is not unwired: `cdp-complete.ts`
   * checks every verb `ScrapeTarget` forwards to when the session OPENS, and a page missing one is
   * `X_SCRAPE_LAUNCHER_INCOMPLETE` naming it — never a refusal at the call, on whichever run first
   * reached the verb. `CompleteCdpPage` below is the same shape with each one required.
   */
  setOfflineMode?(enabled: boolean): Promise<void>;
  /**
   * The browser's own media features — `Emulation.setEmulatedMedia` under CDP. `prefers-color-scheme`
   * is the one this package sets; the array shape is the library's and is restated, not narrowed,
   * because this file is the shape of somebody ELSE's object.
   *
   * OPTIONAL, checked at open, for `setOfflineMode`'s reason.
   *
   * `name` stays a bare `string`. A union of the features this package sets would be this file
   * naming somebody else's vocabulary, and a launcher accepting more would then fail to satisfy
   * the port for no reason — the argument `on(event: string, …)` already makes.
   */
  emulateMediaFeatures?(
    features: readonly { readonly name: string; readonly value: string }[],
  ): Promise<void>;
  /**
   * `event` stays a bare `string` — a union of the names this package subscribes to would be
   * this file naming somebody else's event vocabulary, which is the thing it exists not to do, and
   * a launcher whose emitter is wider would then fail to satisfy the port for no reason.
   *
   * `request`, `console`, `dialog` (`cdp-dialogs.ts`), `popup` (`cdp-popups.ts`), and the pair
   * that is easy to confuse: `pageerror` — an uncaught exception INSIDE the page, which leaves the
   * session perfectly usable — and `error`, which is the renderer CRASHING and is what `X_SCRAPE_PAGE_CRASHED` is raised from. Every
   * payload arrives `unknown` and is read defensively in `cdp-target.ts`; nothing here may name
   * the library's own types for them.
   */
  on(event: string, handler: (payload: unknown) => void): unknown;
  /**
   * How many handlers an event has: `cdp-dialogs.ts` leaves a dialog to a launcher that answers its
   * own. OPTIONAL and not checked at open: without it this driver is the only listener it knows of.
   */
  listenerCount?(event: string): number;
  /**
   * How a run that chose its answers becomes the only one to answer. OPTIONAL and not checked at
   * open: `answerDialogs()` refuses without it, and only where a launcher answers dialogs too.
   */
  removeAllListeners?(event: string): unknown;
  /** OPTIONAL, checked at open, for `setOfflineMode`'s reason. */
  readonly keyboard?: CdpKeyboardLike | undefined;
  /** `page.focus(selector)`. OPTIONAL, checked at open, for `setOfflineMode`'s reason. */
  focus?(selector: string): Promise<void>;
  /**
   * `page.evaluateOnNewDocument(expression)`: a script the browser runs in EVERY document this
   * page navigates to, before any of the document's own scripts — `Page.addScriptToEvaluateOnNewDocument`
   * under CDP. It is the only moment that beats an inlined boot script, which is what a
   * storage-seeded theme choice needs (`ScrapePage.prepare`). The string form, for `evaluate`'s
   * reason. OPTIONAL, checked at open, for `setOfflineMode`'s reason.
   */
  evaluateOnNewDocument?(expression: string): Promise<unknown>;
  /**
   * A raw protocol session, for the one read this package makes that the library has no method
   * for: the accessibility tree (`Accessibility.getPartialAXTree`). OPTIONAL, checked at open, for
   * `setOfflineMode`'s reason.
   */
  createCDPSession?(): Promise<CdpSessionLike>;
  /**
   * Not called by this package since 33.5 (`cdp-proxy-auth.ts`): the library's own answers a site's
   * challenge with the proxy's password. Kept, so a launcher typed with it still fits.
   */
  authenticate?(credentials: {
    readonly username: string;
    readonly password: string;
  }): Promise<void>;
  frames(): readonly CdpFrameLike[];
  close(): Promise<void>;
}

export interface CdpFrameLike {
  name(): string;
  url(): string;
  content(): Promise<string>;
  evaluate(expression: string): Promise<unknown>;
  click(selector: string): Promise<void>;
  type(selector: string, text: string): Promise<void>;
  select(selector: string, ...values: string[]): Promise<string[]>;
}

/**
 * A raw session on the BROWSER target — `browser.target().createCDPSession()` under puppeteer —
 * with the event half `CdpSessionLike` does not need: `Fetch.requestPaused` arrives as an event.
 * `event` stays a bare `string` for `CdpPageLike.on`'s reason.
 */
export interface CdpBrowserSessionLike extends CdpSessionLike {
  on(event: string, handler: (payload: unknown) => void): unknown;
}

/** The browser's own target — `browser.target()` under puppeteer. */
export interface CdpBrowserTargetLike {
  createCDPSession(): Promise<CdpBrowserSessionLike>;
}

export interface CdpBrowserLike {
  newPage(): Promise<CdpPageLike>;
  /**
   * REQUIRED, unlike the page's optional verbs: it is how `allowHosts` reaches every target the
   * browser opens — a popup, a `target=_blank` link — and not only the one page this package
   * created. Page-level interception never sees those, and a rule that holds on one tab of a
   * browser a scraped site controls is advisory. A launcher without it does not compile.
   */
  target(): CdpBrowserTargetLike;
  /**
   * The browser's cookie jar — `cookies()`, `session()` and `restore()` read or write it. OPTIONAL,
   * checked at open, for `CdpPageLike.setOfflineMode`'s reason.
   */
  cookies?(): Promise<unknown>;
  setCookie?(...cookies: readonly unknown[]): Promise<void>;
  /** Ends the browser. For an attached session this is what stops the REMOTE half. */
  close(): Promise<void>;
  /** Drops the local connection and leaves the remote browser running. */
  disconnect?(): Promise<void>;
  process?(): { readonly pid?: number | undefined; kill(signal?: number | string): void } | null;
}

/**
 * What an app passes in: `puppeteer` itself. Both methods are optional so a launcher that can only
 * attach (a provider SDK) still satisfies the port — `remoteBrowser()` refuses one with no
 * `connect` at the call site, with a code, rather than at a property access. `connect` receives the
 * driver's `options` minus `headers`, plus `transport` (puppeteer's `ConnectionTransport`);
 * `launch` receives `pipe: true`, which the caller's options cannot override.
 */
export interface CdpLauncherLike {
  launch?(options: Record<string, unknown>): Promise<CdpBrowserLike>;
  connect?(options: Record<string, unknown>): Promise<CdpBrowserLike>;
}

/** The page verbs `ScrapeTarget` forwards to — required, where `CdpPageLike` leaves them optional. */
export type CdpPageVerb =
  | 'keyboard'
  | 'focus'
  | 'evaluateOnNewDocument'
  | 'createCDPSession'
  | 'setOfflineMode'
  | 'emulateMediaFeatures';

/** The browser's jar, required for the same reason. */
export type CdpBrowserVerb = 'cookies' | 'setCookie';

/** A page carrying every verb the target forwards to — what `cdp-complete.ts` proves at open. */
export type CompleteCdpPage = CdpPageLike &
  Required<Pick<CdpPageLike, Exclude<CdpPageVerb, 'keyboard'>>> & {
    // Spelled out: `Required` drops the `?` and keeps the declared `| undefined`.
    readonly keyboard: CdpKeyboardLike;
  };

/** A browser whose pages are complete and whose jar is present. */
export type CompleteCdpBrowser = Omit<CdpBrowserLike, 'newPage'> &
  Required<Pick<CdpBrowserLike, CdpBrowserVerb>> & { newPage(): Promise<CompleteCdpPage> };

/**
 * A launcher every one of whose browsers is complete. The built-in launchers (`fakeCdpLauncher`)
 * are declared as this, so a verb they drop is a compile error here and not a refusal at open; an
 * app's own `puppeteer` is accepted as `CdpLauncherLike` and checked when the session opens.
 */
export interface CompleteLauncher extends CdpLauncherLike {
  launch?(options: Record<string, unknown>): Promise<CompleteCdpBrowser>;
  connect?(options: Record<string, unknown>): Promise<CompleteCdpBrowser>;
}
