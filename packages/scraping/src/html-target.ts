// A `ScrapeTarget` over recorded HTML: no process, no port, no CDP. This is what `bun test` runs
// against, and it is the reason a scraper's tests need no Chrome.
//
// The rule that makes it worth having: an UNRECORDED request THROWS. A driver that quietly fell
// through to the network would make a green offline suite that is secretly hitting production —
// the exact failure an offline driver exists to prevent.

import type { SleepClock } from '@ultimat3/core';
import type { ColorScheme } from './color-scheme';
import { ownSite } from './dialogs';
import { browserUnreachable, downloadTimeout, fixtureMissing, fixtureStale } from './error-throws';
import { popupTimeout } from './error-throws-tabs';
import { htmlAccessibility } from './html-a11y';
import { queryHtml } from './html-query';
import { markupBase, markupRequests } from './html-requests';
import type { InterceptRules } from './intercept';
import { interceptVerdict, refusalEntry } from './intercept';
import { parseKeyChord } from './key-chord';
import { framedPng, laidOutPdf } from './offline-capture';
import type { OfflineDialogs } from './offline-dialogs';
import { offlineDialogs } from './offline-dialogs';
import type { OfflineDocument } from './offline-document';
import { queryDocument, setValue, typeInto } from './offline-document';
import type { PageRecording } from './recording';
import { splitDownload } from './recording';
import type { ConsoleLine, NetworkEntry, NetworkRing, PageError } from './rings';
import { boundedRing } from './rings';
import type { DocumentWatch } from './robots-watch';
import type { SessionSnapshot } from './session-state';
import { EMPTY_SESSION } from './session-state';
import type {
  AxNode,
  CaptureOptions,
  ElementSnapshot,
  FrameRef,
  GotoOptions,
  PdfOptions,
  ScrapeCookie,
  ScrapeDownloadFile,
  ScrapeTarget,
} from './target';

export type RecordingLookup = (url: string) => Promise<PageRecording | undefined>;

export interface HtmlTargetInit {
  readonly driver: string;
  readonly lookup: RecordingLookup;
  readonly rules: InterceptRules;
  readonly clock: SleepClock;
  /** Where recordings come from, for the cause line: a directory, or `fakeBrowser()`. */
  readonly source: string;
  readonly start?: PageRecording | undefined;
  /** What was typed into `start` while it stood in the place of the page that opened it. */
  readonly typed?: TypedState | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly cookies?: readonly ScrapeCookie[] | undefined;
  /** What `page.session()` answers, so a fixture can assert on the browser-to-HTTP handoff. */
  readonly session?: SessionSnapshot | undefined;
  /** Told of every page this target opens, a click's and a redirect's included (`robots-watch.ts`). */
  readonly onDocument?: DocumentWatch | undefined;
  /** What a tab opened from another shares with it. Absent: this target is the session's first. */
  readonly opener?: { readonly network: NetworkRing; readonly dialogs: OfflineDialogs } | undefined;
}

/** What a run typed into a page and into each of its frames, over the recorded markup. */
interface TypedState {
  readonly page: ReadonlyMap<string, string>;
  readonly frames: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

const EMPTY: PageRecording = { url: 'about:blank', html: '' };

/**
 * A recorded map, read by a key that came out of the RECORDING's own markup — a selector, an
 * expression, an `<iframe name>`. Plain indexing walks the prototype chain, so `name="constructor"`
 * resolved to `Object` rather than to `undefined` and `fixtureMissing` never threw; the run then
 * carried a function where an HTML string belongs. Offline driver only, and it is still worth
 * closing: the confusing test failure it produces costs more to read than this line does.
 */
const recorded = (
  map: Readonly<Record<string, string>> | undefined,
  key: string,
): string | undefined => (map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined);

export function htmlTarget(init: HtmlTargetInit): ScrapeTarget {
  const consoleRing = boundedRing<ConsoleLine>();
  const networkRing = init.opener?.network ?? boundedRing<NetworkEntry>();
  const dialogs = init.opener?.dialogs ?? offlineDialogs(init.clock);
  // Built and never pushed to, deliberately: this target parses markup and executes none of it, so
  // there is no uncaught exception for it to have. It ANSWERS rather than omitting the ring —
  // `page.pageErrors()` returning `[]` here is the honest "nothing threw, and nothing could",
  // where a missing ring would be a page method that throws on two of the three drivers.
  // `driver-parity.test.ts` pins the divergence, beside the box/hit-target one it already carries.
  const pageErrorRing = boundedRing<PageError>();
  const overlay = new Map<string, string>();
  /**
   * One overlay per FRAME, held here rather than in the frame target, because `frames()` builds a
   * fresh target on every call — `page.frame(name)` re-resolves per operation, by design — so an
   * overlay owned by the target would be discarded between the `clear` and the `type` a single
   * `fill` performs. Keyed by name and URL together: two frames may share either one alone.
   */
  const frameOverlays = new Map<string, Map<string, string>>();
  const typedNow = (): TypedState => ({ page: new Map(overlay), frames: new Map(frameOverlays) });
  const typeBack = (typed: TypedState | undefined): void => {
    overlay.clear();
    for (const [key, value] of typed?.page ?? []) overlay.set(key, value);
    frameOverlays.clear();
    for (const [key, value] of typed?.frames ?? []) frameOverlays.set(key, new Map(value));
  };
  typeBack(init.typed);
  let page: PageRecording = init.start ?? EMPTY;
  const site = ownSite(() => page.url);
  let armed: string | undefined;
  // The tab the last trigger opened, until `popup()` takes it.
  let opened: (() => ScrapeTarget) | undefined;
  // `null` and not `'no-preference'`: nothing set one, which is the launcher's own default and not
  // a value this driver invents — and it is what keeps an unframed picture's bytes unchanged.
  let colorScheme: ColorScheme | null = null;
  let closed = false;
  // `page.offline(true)`: every navigation fails until it is cleared, as in a browser.
  let offline = false;
  let session: SessionSnapshot = init.session ?? {
    ...EMPTY_SESSION,
    cookies: init.cookies ?? [],
  };

  const live = (): void => {
    if (closed) throw browserUnreachable(init.driver, 'the offline target is already closed');
  };

  const pageDocument: OfflineDocument = {
    html: () => {
      live();
      return page.html;
    },
    overlay,
  };

  const query = (selector: string): Promise<readonly ElementSnapshot[]> =>
    queryDocument(pageDocument, selector);

  const at = async (selector: string): Promise<ElementSnapshot | undefined> =>
    (await query(selector))[0];

  /** Interception, offline: every request the markup would make, judged by the same rule. */
  const intercept = (recording: PageRecording): void => {
    for (const request of markupRequests(recording.html, recording.url)) {
      const verdict = interceptVerdict(request.url, request.resourceType, init.rules);
      const now = init.clock.now().getTime();
      networkRing.push(
        verdict === 'allow'
          ? {
              method: 'GET',
              url: request.url,
              resourceType: request.resourceType,
              at: now,
              status: 200,
            }
          : refusalEntry(request.url, request.resourceType, verdict, now),
      );
    }
  };

  const load = async (url: string): Promise<void> => {
    init.onDocument?.(url);
    const found = await init.lookup(url);
    if (found === undefined) throw fixtureMissing(url, init.source);
    if (init.maxAgeMs !== undefined && found.recordedAt !== undefined) {
      const age = init.clock.now().getTime() - new Date(found.recordedAt).getTime();
      if (age > init.maxAgeMs) throw fixtureStale(url, age, init.maxAgeMs);
    }
    // Recorded under the address asked for, holding another: the browser was redirected there.
    if (found.url !== url) init.onDocument?.(found.url);
    page = found;
    overlay.clear();
    // A navigation is a new document tree, frames included: a value typed into the old page's
    // frame must not answer a query on the new one's.
    frameOverlays.clear();
    armed = undefined;
    networkRing.push({
      method: 'GET',
      url,
      resourceType: 'document',
      status: 200,
      at: init.clock.now().getTime(),
    });
    intercept(found);
    dialogs.raise(found);
  };

  /** A tab of this session: its own document and form state, over the same recordings. */
  const tab = (start?: PageRecording, typed?: TypedState): ScrapeTarget =>
    htmlTarget({ ...init, start, typed, session, opener: { network: networkRing, dialogs } });

  /** What a click does beside navigating. Every click re-arms, a plain one to nothing. */
  const clicked = async (selector: string, element: ElementSnapshot): Promise<void> => {
    const id = element.attrs['id'];
    const names = id === undefined ? [selector] : [selector, id, `#${id}`];
    // The file and the tab are the LAST click's, as on the browser driver.
    armed = names.map((name) => recorded(page.downloads, name)).find((file) => file !== undefined);
    const popup = names.map((name) => recorded(page.popups, name)).find((url) => url !== undefined);
    opened = undefined;
    dialogs.raise(page, names);
    if (popup === undefined) return;
    // Loaded by the click, as a browser loads it: what it says and asks for is listed from then on,
    // whether or not the run takes it.
    const target = tab();
    await target.goto(new URL(popup, page.url).toString(), { timeoutMs: 0 });
    opened = () => target;
  };

  /**
   * An `<a target="_blank">`. This driver has always shown its page in place of the one the link
   * was on, and run bodies written for that still pass; `popup()` is what tells the two apart: it
   * hands out the page that loaded as a tab, with what was typed into it here, and puts this one
   * back as it was.
   */
  const openBlank = async (href: string): Promise<void> => {
    const left = { page, typed: typedNow() };
    await navigate(href, markupBase(page.html, page.url));
    const landed = page;
    opened = () => {
      const popup = tab(landed, typedNow());
      page = left.page;
      typeBack(left.typed);
      return popup;
    };
  };

  /** `from`: what a relative address is relative to — the page's, and for a link its `<base>`. */
  const navigate = async (url: string, from = page.url): Promise<void> => {
    live();
    if (offline) throw browserUnreachable(`${init.driver} goto ${url}`, 'the browser is offline');
    let absolute: string;
    try {
      absolute = new URL(url, from === 'about:blank' ? undefined : from).toString();
    } catch {
      throw fixtureMissing(url, init.source);
    }
    await load(absolute);
  };

  const overlayFor = (key: string): Map<string, string> => {
    const found = frameOverlays.get(key);
    if (found !== undefined) return found;
    const created = new Map<string, string>();
    frameOverlays.set(key, created);
    return created;
  };

  /**
   * A frame target: the parent's, with every verb that touches a DOCUMENT re-pointed at this
   * frame's. `...base` is what makes the spread dangerous — a verb nobody overrides silently acts
   * on the parent — so the document verbs are listed here even where the body is one line.
   *
   * `click` navigates NOTHING, and that is a real limit rather than an oversight: a
   * `PageRecording.frames` entry is one static document, so there is no second frame document for
   * a click to land on. What it must never do is navigate the PARENT, which is what inheriting
   * `base.click` did — `driver-parity-frames.test.ts` pins that on all three drivers. `evaluate` and
   * `download` stay the parent's: the recording format keys evaluations and downloads per PAGE,
   * so a frame has no map of its own to read.
   */
  const frameTarget = (html: string, url: string, key: string): ScrapeTarget => {
    const document: OfflineDocument = {
      html: () => {
        live();
        return html;
      },
      overlay: overlayFor(key),
    };
    return {
      ...base,
      url: () => url,
      content: () => Promise.resolve(html),
      query: (selector) => queryDocument(document, selector),
      async click(selector: string): Promise<void> {
        const element = (await queryDocument(document, selector))[0];
        if (element === undefined) throw fixtureMissing(`${url} ${selector}`, init.source);
        await clicked(selector, element);
      },
      type: (selector, text) => typeInto(document, selector, text),
      clear: (selector) => setValue(document, selector, ''),
      select: (selector, values) => setValue(document, selector, values[0] ?? ''),
      // The frame's OWN document, for `click`'s reason: inheriting `base.focus` would refuse a
      // selector that exists only in the frame, and accept one that exists only in the parent.
      async focus(selector: string): Promise<void> {
        const element = (await queryDocument(document, selector))[0];
        if (element === undefined) throw fixtureMissing(`${url} ${selector}`, init.source);
      },
      // The frame's OWN markup, for `click`'s reason: the parent's would describe the wrong form.
      async accessibility(selector: string, max: number): Promise<readonly AxNode[]> {
        live();
        return await htmlAccessibility(html, selector, max);
      },
      frames: () => Promise.resolve([]),
    };
  };

  const base: ScrapeTarget = {
    driver: init.driver,
    console: consoleRing,
    network: networkRing,
    pageErrors: pageErrorRing,
    dialogs: dialogs.ring,
    answerDialogs(answers): void {
      site.chosen();
      dialogs.answer(answers, site.now);
    },
    url: () => page.url,
    async goto(url: string, _options: GotoOptions): Promise<void> {
      opened = undefined;
      await site.going(() => navigate(url));
    },
    content: (): Promise<string> => {
      live();
      return Promise.resolve(page.html);
    },
    query,
    async click(selector: string): Promise<void> {
      const element = await at(selector);
      if (element === undefined) throw fixtureMissing(`${page.url} ${selector}`, init.source);
      await clicked(selector, element);
      // A recorded popup stands for whatever the click would run: this page stays where it is.
      if (opened !== undefined) return;
      const link = element.tag === 'a' ? element.attrs['href'] : undefined;
      const href = element.attrs['data-goto'] ?? link;
      if (href === undefined || href === '') return;
      if (href === link && element.attrs['target']?.toLowerCase() === '_blank') {
        await openBlank(href);
      } else {
        await navigate(href, markupBase(page.html, page.url));
      }
    },
    type: (selector: string, text: string): Promise<void> => typeInto(pageDocument, selector, text),
    clear: (selector: string): Promise<void> => setValue(pageDocument, selector, ''),
    select: (selector: string, values: readonly string[]): Promise<void> =>
      setValue(pageDocument, selector, values[0] ?? ''),
    /**
     * PARSED and then resolved, for `setColorScheme`'s reason and not `setOfflineMode`'s. There is
     * no JS engine here, so no `keydown` listener can hear the chord — but the one thing this
     * driver CAN be wrong about, the chord's spelling, is checked by the same `parseKeyChord` the
     * real driver runs, so `'Ctrl+K'` is `X_SCRAPE_KEY_INVALID` offline exactly as it is live. What
     * it cannot prove is that the page reacted; a test that needs that runs on `localBrowser()`.
     */
    press(chord: string): Promise<void> {
      live();
      parseKeyChord(chord);
      // A key is a trigger on the browser driver, so it disarms here too: no recorded key makes a
      // file or opens a tab.
      armed = undefined;
      opened = undefined;
      return Promise.resolve();
    },
    /** The selector must exist, as `click` requires — a focus on nothing is a fixture gap. */
    async focus(selector: string): Promise<void> {
      const element = await at(selector);
      if (element === undefined) throw fixtureMissing(`${page.url} ${selector}`, init.source);
    },
    /**
     * The HTML-AAM mapping of the markup (`html-a11y.ts`) — ARIA, the implicit role, label
     * association — never `role=` read alone. What it cannot see is CSS and script: a role a
     * stylesheet hides or a script adds is a test for `localBrowser()`/`remoteBrowser()`.
     */
    async accessibility(selector: string, max: number): Promise<readonly AxNode[]> {
      live();
      return await htmlAccessibility(page.html, selector, max);
    },
    evaluate(expression: string): Promise<unknown> {
      live();
      const answer = recorded(page.evaluate, expression);
      // Unrecorded and therefore refused, for the same reason an unrecorded page is: an offline
      // driver that invented an answer here would make the assertion above it meaningless.
      if (answer === undefined)
        throw fixtureMissing(`${page.url} evaluate(${expression})`, init.source);
      return Promise.resolve(JSON.parse(answer) as unknown);
    },
    /**
     * CUTS this driver's own network, never a resolved no-op: while set, every navigation — a
     * `goto`, a link's click — fails with the code a browser's failed navigation carries under the
     * real driver (`X_SCRAPE_BROWSER_UNREACHABLE`), so an offline test that navigates fails here
     * too. The app's own offline code never runs on a driver with no JS engine, so an assertion on
     * what it renders fails rather than passing — the lie a resolved promise used to tell.
     */
    // `async`, so a closed target REJECTS rather than escaping `page.offline(true).catch(…)`.
    async setOfflineMode(enabled: boolean): Promise<void> {
      live();
      offline = enabled;
    },
    /**
     * ACCEPTED and recorded — the line between this and `setOfflineMode`, which cuts navigations,
     * is which side of a capture the verb is on, not whether this driver has a browser.
     *
     * `setOfflineMode` must CUT something because an offline ASSERTION is reachable here: this
     * driver answers content, so a resolved no-op would let `expect(page).toShow('queued')` go
     * green against an app that was online the whole time. A colour preference has no such
     * assertion to pass. Nothing here
     * evaluates CSS, and the only thing a preference could be wrong ABOUT is a picture — which on
     * this driver is `FAKE_PNG`, a constant that claims nothing about a theme, exactly as `pdf()`
     * answers `FAKE_PDF` rather than refusing.
     *
     * Refusing would cost the capability its unit test. `x shot --island` is proved end to end on
     * a machine with no Chrome by driving this driver, so a refusal here makes the command
     * untestable offline — and the picture it would be protecting does not exist.
     *
     * Observable through the PICTURE, which is the only place it could ever be wrong: `framedPng`
     * answers different deterministic bytes per scheme, exactly as it already does per clip, so a
     * driver that silently dropped the preference fails a test rather than passing every one.
     */
    setColorScheme(scheme: ColorScheme): Promise<void> {
      // `'no-preference'` is a CLEAR on the real driver, so it is a clear here — and the picture
      // goes back to the unframed bytes, which is the same fact stated in the one place a fake can
      // state it.
      colorScheme = scheme === 'no-preference' ? null : scheme;
      return Promise.resolve();
    },
    /**
     * ACCEPTED, for `setColorScheme`'s reason. This driver parses
     * markup and executes none of it, so there is no document script for the expression to run
     * ahead of — and no assertion a resolved promise could let through: what a prepared script
     * seeds is the INPUT to a boot this driver never runs. Refusing would cost `x shot` and every
     * `ui.*` tool their unit tests on a machine with no Chrome, for an outcome that does not exist
     * here. `live()` still refuses a closed target, which is the one thing this can be wrong about
     * — and `async`, so that refusal REJECTS rather than escaping a caller's `.catch()`.
     */
    async prepare(_expression: string): Promise<void> {
      live();
    },
    screenshot: (options: CaptureOptions): Promise<Uint8Array> =>
      Promise.resolve(framedPng(options.clip, colorScheme)),
    pdf: (options: PdfOptions): Promise<Uint8Array> => Promise.resolve(laidOutPdf(options)),
    cookies: (): Promise<readonly ScrapeCookie[]> => Promise.resolve(session.cookies),
    session: (): Promise<SessionSnapshot> => Promise.resolve(session),
    restore: (next: SessionSnapshot): Promise<void> => {
      session = next;
      return Promise.resolve();
    },
    // `async`, so the refusal REJECTS: the method is typed `Promise<ScrapeDownloadFile>` and a
    // synchronous `throw` from one escapes past `download().catch(…)` at every caller.
    async download(options: { readonly timeoutMs: number }): Promise<ScrapeDownloadFile> {
      if (armed === undefined) throw downloadTimeout(options.timeoutMs, page.url);
      const { filename, contents } = splitDownload(armed);
      armed = undefined;
      return { filename, bytes: new TextEncoder().encode(contents) };
    },
    /** At once or not at all, as `download` is: a recording has no tab still on its way. */
    async popup(options): Promise<ScrapeTarget> {
      live();
      const open = opened;
      if (open === undefined) throw popupTimeout(options.timeoutMs, page.url);
      opened = undefined;
      return open();
    },
    async frames(): Promise<readonly FrameRef[]> {
      const refs: FrameRef[] = [];
      const from = markupBase(page.html, page.url);
      for (const element of await queryHtml(page.html, 'iframe')) {
        const name = element.attrs['name'] ?? element.attrs['id'] ?? '';
        const src = element.attrs['src'] ?? '';
        const html = recorded(page.frames, name) ?? recorded(page.frames, src);
        if (html === undefined)
          throw fixtureMissing(`${page.url} iframe ${name || src}`, init.source);
        const url = src === '' ? page.url : new URL(src, from).toString();
        refs.push({
          name,
          url,
          selector: element.attrs['id'] === undefined ? undefined : `#${element.attrs['id']}`,
          target: frameTarget(html, url, `${name}\u0000${url}`),
        });
      }
      return refs;
    },
    close(): Promise<void> {
      closed = true;
      return Promise.resolve();
    },
  };
  return base;
}
