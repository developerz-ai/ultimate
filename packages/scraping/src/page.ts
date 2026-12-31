// The vocabulary a `run()` body writes against — small, declarative, and driver-blind. Every verb
// is here because every scraper in the audit re-implemented it and nothing else; a new one is a
// second way to do something already on this list. NO COUNT: this said "Fourteen verbs" against
// twenty-three, and a prose ordinal is wrong the moment the next verb lands.
//
// Nothing here mentions puppeteer, CDP, a frame handle or a locator. That is the seam: a run body
// written against this file runs unchanged on a real browser, on a recorded fixture and on a
// parsed HTML string, which is what makes `bun test` need no Chrome.

import type { Secret } from '@ultimat3/core';
import type { ActionabilityState } from './actionability';
import type { CaptureFraming } from './capture-clip';
import type { ColorScheme } from './color-scheme';
import type { DialogAnswers, PageDialog } from './dialogs';
import type { PdfRequest } from './pdf-request';
import type { ConsoleLine, NetworkEntry, PageError } from './rings';
import type { SessionSnapshot } from './session-state';
import type { AxNode, ElementSnapshot, ScrapeCookie, ScrapeDownloadFile } from './target';

export interface WaitOptions {
  readonly state?: ActionabilityState | undefined;
  /** Milliseconds. Falls back to the scrape's own `timeout`. */
  readonly timeout?: number | undefined;
}

/** How many matches `accessibility()` describes. A bound, because each match is a round trip. */
export interface AccessibilityOptions {
  readonly max?: number | undefined;
}

export const DEFAULT_ACCESSIBILITY_MAX = 25;

export interface ElementValue {
  readonly tag: string;
  readonly text: string;
  /** The control's value, `''` for anything that is not one. */
  readonly value: string;
  readonly attrs: Readonly<Record<string, string>>;
}

/**
 * A frame, or the document — everything both can do. Held as a LAZY handle: every method
 * re-resolves its underlying frame at call time, so a handle taken before a navigation still
 * addresses the right frame afterwards rather than a detached one.
 */
export interface ScrapeFrame {
  url(): string;
  /** Blocks until the element reaches `state` (default `actionable`), then answers its snapshot. */
  waitFor(selector: string, options?: WaitOptions): Promise<ElementSnapshot>;
  /**
   * Waits for the element to be visible, enabled, unobstructed and STILL before clicking. A raw
   * driver's click waits for the selector alone, which is why every app that uses one grows a
   * `waitForTimeout(800)` somewhere above it.
   */
  click(selector: string, options?: WaitOptions): Promise<void>;
  /** Appends. A `Secret` marks this page as carrying one, which refuses later pixel captures. */
  type(selector: string, text: string | Secret, options?: WaitOptions): Promise<void>;
  /** Clears first, then types — the spelling a login form wants. */
  fill(selector: string, text: string | Secret, options?: WaitOptions): Promise<void>;
  select(selector: string, values: readonly string[], options?: WaitOptions): Promise<void>;
  /**
   * Waits for the element to be actionable, then moves focus to it — the setup for a `press()`,
   * and the half of keyboard navigation a click cannot stand in for.
   */
  focus(selector: string, options?: WaitOptions): Promise<void>;
  /**
   * A key chord on whatever holds focus: `'Meta+K'`, `'Escape'`, `'Shift+Tab'`, `'Enter'`.
   * Modifiers are `Meta`, `Control`, `Alt`, `Shift`, in the browser's own spelling — `'Ctrl+K'`
   * is `X_SCRAPE_KEY_INVALID` on every driver, offline included, because the parse is the one
   * thing an offline driver can be wrong about. The browser has ONE keyboard, so a chord pressed
   * through a frame handle reaches whichever element that frame's `focus()` put focus on.
   */
  press(chord: string): Promise<void>;
  /**
   * What a screen reader is told about each match — role and name after ARIA and label
   * association, which `query()` cannot answer from attributes. At most `options.max` (default
   * `DEFAULT_ACCESSIBILITY_MAX`) nodes, in document order, read from THIS handle's document — a
   * frame handle reads the frame's. A browser answers what it computed; the offline drivers answer
   * the HTML-AAM mapping of the markup (`html-a11y.ts`), never `role=` read alone: a `<div onclick>`
   * maps to no role and no name on every driver, and that IS the finding.
   */
  accessibility(selector: string, options?: AccessibilityOptions): Promise<readonly AxNode[]>;
  /**
   * Every match, as SNAPSHOTS — `visible`, `enabled` and (on a driver with a layout engine) the
   * box and hit-target, which `values()` projects away.
   *
   * It exists because `ScrapeTarget.query` already answered all of that and nothing above it
   * exposed it, so the first caller that needed "is this visible?" wrote its own
   * `display !== 'none' && visibility !== 'hidden' && opacity !== '0'` — a second definition of
   * "visible" in one framework. `values()` remains the projection for row assembly; this is the
   * read for a decision about an element.
   */
  query(selector: string): Promise<readonly ElementSnapshot[]>;
  /** Every match, as values. Row assembly is the app's business, never the framework's. */
  values(selector: string): Promise<readonly ElementValue[]>;
  /** The first match's text, or `''`. */
  text(selector?: string): Promise<string>;
  /** Serialised HTML, redacted by value and with password fields blanked. */
  html(): Promise<string>;
  count(selector: string): Promise<number>;
  /** The expression's result, `unknown` — parse it with a schema, never cast it. */
  evaluate(expression: string): Promise<unknown>;
  /**
   * A child frame by name, `id`, or `<iframe>` selector. RE-RESOLVED on every call made through
   * the returned handle: a frame handle captured before a re-navigation is the single biggest
   * correctness trap in this whole vocabulary, and the type cannot express "stale" — so nothing
   * here holds one.
   */
  frame(nameOrSelector: string): ScrapeFrame;
}

/**
 * `fullPage`, or a `clip` — never both. `timeout` is gone with the port's; see `CaptureOptions`.
 *
 * A clip is what makes a capture reviewable by a vision model: the whole viewport spends the
 * reader's scarce pixels on everything that is not the component under review.
 */
export type CaptureRequest = CaptureFraming;

export interface DownloadRequest {
  readonly timeout?: number | undefined;
}

export interface PopupRequest {
  /** Milliseconds. Falls back to the scrape's own page timeout. */
  readonly timeout?: number | undefined;
}

export interface ScrapePage extends ScrapeFrame {
  /**
   * Navigate. Refused before a byte leaves when the host is not in `allowHosts`
   * (`X_SCRAPE_HOST_BLOCKED`) or robots.txt disallows the path (`X_SCRAPE_ROBOTS_DISALLOWED`).
   */
  goto(url: string, options?: { readonly timeout?: number | undefined }): Promise<void>;
  /** PNG bytes. REFUSED once a secret has been typed into this page — see `secrets.ts`. */
  screenshot(options?: CaptureRequest): Promise<Uint8Array>;
  /**
   * PDF bytes, laid out as asked: paper (`format`, or `widthMm` + `heightMm`), `marginMm`,
   * `printBackground`, `headerHtml`/`footerHtml`. Two sizes are `X_SCRAPE_PDF_OPTIONS_INVALID`.
   * Refused once a secret was typed, for `screenshot()`'s reason.
   */
  pdf(options?: PdfRequest): Promise<Uint8Array>;
  /**
   * The file the last click, key or navigation on THIS tab produced — the newest since it, older
   * ones cleared — or `X_SCRAPE_DOWNLOAD_TIMEOUT`. Never a file an earlier trigger made, nor one of
   * a tab `popup()` handed out; a file from a tab the run did not take is its opener's.
   */
  download(options?: DownloadRequest): Promise<ScrapeDownloadFile>;
  /**
   * The tab the last click, key or navigation opened — a `target="_blank"` link, `window.open` —
   * as a page of its own: every verb, the same host rules, pacing, secrets and cookies. Waits for
   * one, and `X_SCRAPE_TIMEOUT` says none came. Two tabs from one click are two calls, in the order
   * they opened. The page it was opened from stays where it was, and stays usable. One exception,
   * for run bodies written before this verb: OFFLINE, a click on a plain `<a target="_blank">`
   * shows its page in place of the opener until this is called, which puts the opener back. So
   * take the tab before reading the page it came from.
   *
   * This and the three below are optional HERE alone, for a page of an app's own written against
   * 33.4. Every page a run is handed has them, `Required<ScrapePage>`: the type to give a helper
   * that calls one.
   */
  popup?(options?: PopupRequest): Promise<ScrapeTab>;
  /**
   * What the next JavaScript dialogs are answered, on every tab of this session, until the next
   * call. A `confirm` and a `prompt` are answered NO until this says otherwise, so set it before
   * the click that asks: `page.answerDialogs({ confirm: 'accept' })`. Rows left out are the default.
   * A prompt's text is for the site this page is on: a tab of another origin is told no.
   */
  answerDialogs?(answers: DialogAnswers): void;
  /**
   * The dialogs this session's tabs opened, oldest first, the bounded tail: this is where an
   * alert's text is read. Each was answered the moment it opened, except on a launcher whose own
   * code listens for `dialog`: until `answerDialogs()` is called that code answers them, one it
   * leaves open holds the page, and they are listed with no `answer`.
   */
  dialogs?(): readonly PageDialog[];
  /** How many the bound threw away, for `networkDropped()`'s reason. */
  dialogsDropped?(): number;
  cookies(): Promise<readonly ScrapeCookie[]>;
  /**
   * Tell the wedge watchdog the run is working on a channel this page cannot see — the app's own
   * CDP session, a long warm-up. Every verb here already reports; this is for the work that does
   * not go through one. Touches the watchdog's idle clock only and counts no usage. Present on
   * every driver, so a run body never branches on which one it has.
   */
  activity(): void;
  /**
   * Cut the BROWSER's network, or restore it — what a PWA's offline behaviour has to be tested
   * against. Never a resolved no-op: the browser driver sets the browser's own condition, and the
   * offline drivers cut their own navigations (`X_SCRAPE_BROWSER_UNREACHABLE` while set, the code
   * a browser's failed navigation carries). Patching `fetch` in the test process cannot reach a
   * browser's requests, which is why this exists at all.
   */
  offline(enabled: boolean): Promise<void>;
  /**
   * Tell the browser what the user's OS colour preference is, so a component that resolves its own
   * theme resolves to this one. `'no-preference'` CLEARS the override and gives the browser's own
   * answer back — it is not a third value a stylesheet can match.
   *
   * The INPUT, never the outcome: an attribute on the document is the outcome of a theme decision
   * and the component owns that — one honouring `'system'` overwrites or deletes it on mount, and
   * the picture then shows the theme the component chose rather than the one that was asked for.
   *
   * ACCEPTED on every driver: the offline drivers evaluate no CSS, but they answer different
   * deterministic bytes per scheme, so the one thing a preference could be wrong about is still
   * under test. A launcher without the method does not compile (`CdpPageLike`).
   */
  colorScheme(scheme: ColorScheme): Promise<void>;
  /**
   * A script the browser runs in EVERY document this page navigates to, BEFORE the document's
   * own scripts — the one moment that beats an inlined boot script. Call it before `goto()`: what
   * it seeds (a `localStorage` key a boot reads, a flag a component checks) is then in place for
   * the first script the page executes, where an `evaluate()` after navigation is one boot too
   * late. Same string discipline as `evaluate()`: an expression, never a closure.
   *
   * ACCEPTED on every driver, for `colorScheme()`'s reason: the offline drivers run no scripts,
   * so nothing there could be wrong about it. A launcher without the method does not compile.
   */
  prepare(expression: string): Promise<void>;
  /**
   * The handoff, made explicit: what the HTTP leg will send, as a value an author can inspect and
   * a fixture can assert on. `http` uses it automatically — this is for seeing what carried over.
   */
  session(): Promise<SessionSnapshot>;
  /** The bounded tail. Bounded because a long run's full history is an OOM, not a log. */
  console(): readonly ConsoleLine[];
  /**
   * The uncaught exceptions the page threw, which `console()` does NOT carry: an island that
   * throws calls no console method, so a scrape reading console alone sees a page that looks
   * silent and is broken. Empty on a driver with no JS engine — the offline drivers parse HTML
   * and never execute it, so nothing there can throw.
   */
  pageErrors(): readonly PageError[];
  network(): readonly NetworkEntry[];
  /**
   * How many entries the bound above threw away. It is the same honesty `Ring.dropped` carries:
   * any count taken from `network()` — the run's `refused` total included — is a floor once this
   * is non-zero, and a scrape that blocked 5,000 images otherwise reports 200 with no hint.
   */
  networkDropped(): number;
  /**
   * The same honesty for the errors, and it is the count a verdict gates on: an island throwing
   * inside a `requestAnimationFrame` produces thousands, and "3 page errors" read off a bounded
   * tail of 200 would be a number a reader trusts and should not.
   */
  pageErrorsDropped(): number;
}

/** What each callback of a run is handed beside its own fields: a page with every verb there. */
export interface RunPage {
  readonly page: Required<ScrapePage>;
}

/** A tab the site opened, from `page.popup()`: `await using tab = await page.popup()`. */
export interface ScrapeTab extends Required<ScrapePage>, AsyncDisposable {
  /** Closes this tab alone. Twice is once, and one the site closed itself is closed already. */
  close(): Promise<void>;
}
