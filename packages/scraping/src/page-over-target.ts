// The ONE implementation of the page vocabulary, over the `ScrapeTarget` port. Real browser,
// recorded fixture and parsed HTML all reach `run()` through this file — so actionability, frame
// re-resolution, host enforcement and secret taint are written once and cannot drift between the
// driver a test uses and the driver production uses.

import type { Secret, SleepClock } from '@ultimat3/core';
import { finiteCount, hostDecision, isSecret, revealSecret } from '@ultimat3/core';
import type { ActionabilityState } from './actionability';
import { awaitActionable } from './actionability';
import { assertCaptureFraming } from './capture-clip';
import { deadline } from './clock';
import type { ColorScheme } from './color-scheme';
import type { DialogAnswers } from './dialogs';
import { resolveDialogAnswers } from './dialogs';
import { isDocumentReplaced, reread } from './document-replaced';
import { hostBlocked, secretExposed, selectorMissing } from './error-throws';
import { targetIncomplete } from './error-throws-tabs';
import type {
  AccessibilityOptions,
  CaptureRequest,
  DownloadRequest,
  ElementValue,
  PopupRequest,
  ScrapeFrame,
  ScrapePage,
  ScrapeTab,
  WaitOptions,
} from './page';
import { DEFAULT_ACCESSIBILITY_MAX } from './page';
import { type PdfRequest, pdfLayoutOf } from './pdf-request';
import type { RobotsGate } from './robots';
import type { ScrapeSecrets } from './secrets';
import { safeConsole, safeDialogs, safeHtml, safeNetwork, safePageErrors } from './secrets';
import type {
  AxNode,
  CaptureOptions,
  ElementSnapshot,
  QueryOptions,
  ScrapeCookie,
  ScrapeDownloadFile,
  ScrapeTarget,
} from './target';
import { ROOT_SELECTOR } from './target';
import type { UsageMeter } from './usage';

export interface PageContext {
  readonly clock: SleepClock;
  /**
   * Called before EVERY operation, poll included. This is what the wedge watchdog measures: the
   * gap between two of these is the definition of "the browser stopped answering", and putting
   * the hook here rather than in a wrapper means no page method can forget to report.
   */
  readonly onActivity?: (() => void) | undefined;
  /** Awaited before each navigation. `rate.ts` builds it; omitted means unpaced. */
  readonly pace?: ((signal?: AbortSignal) => Promise<void>) | undefined;
  readonly allowHosts: readonly string[];
  readonly defaultTimeoutMs: number;
  readonly secrets?: ScrapeSecrets | undefined;
  readonly robots?: RobotsGate | undefined;
  readonly signal?: AbortSignal | undefined;
  /** The run's meter. Counts a navigation where the wedge watchdog is told about one. */
  readonly usage?: UsageMeter | undefined;
}

/**
 * Mutable, shared by the page, every frame under it and every tab it opened: a taint is a property
 * of the SESSION. The site carries what was typed into one tab to the next.
 */
interface PageState {
  tainted: boolean;
}

type Resolve = () => Promise<ScrapeTarget>;

/** Every operation resolves its target through this, so every operation reports activity. */
const watched = (resolve: Resolve, ctx: PageContext): Resolve => {
  return () => {
    ctx.onActivity?.();
    return resolve();
  };
};

const rereadOf = (ctx: PageContext) => ({
  clock: ctx.clock,
  timeoutMs: ctx.defaultTimeoutMs,
  signal: ctx.signal,
});

/**
 * What the site is told, by a field or a prompt. A `Secret` taints the session, and joins what is
 * redacted: one the run made itself is in no `secrets:` row, and a site shows back what it was told.
 */
const told = (text: string | Secret, ctx: PageContext, state: PageState): string => {
  if (!isSecret(text)) return text;
  const value = revealSecret(text);
  state.tainted = true;
  ctx.secrets?.conceal(value);
  return value;
};

const toValue = (snapshot: ElementSnapshot): ElementValue => ({
  tag: snapshot.tag,
  text: snapshot.text,
  value: snapshot.value,
  attrs: snapshot.attrs,
});

/**
 * One look of a wait. A page between two documents has no element YET, so it is `undefined`: the
 * poll goes on inside its own budget, on whatever document comes next.
 */
async function first(
  resolve: Resolve,
  selector: string,
  options?: QueryOptions,
): Promise<ElementSnapshot | undefined> {
  const target = await resolve();
  try {
    return (await target.query(selector, options))[0];
  } catch (thrown) {
    if (isDocumentReplaced(thrown)) return undefined;
    throw thrown;
  }
}

function frameOver(
  rawResolve: Resolve,
  ctx: PageContext,
  state: PageState,
  seed: string,
): ScrapeFrame {
  const resolve = watched(rawResolve, ctx);
  let lastUrl = seed;
  const timeoutFor = (options: WaitOptions | undefined): number =>
    options?.timeout ?? ctx.defaultTimeoutMs;
  /** A read, asked again of the document that replaced the one it was sent to. Never an act. */
  const read = <T>(ask: (target: ScrapeTarget) => Promise<T>): Promise<T> =>
    reread(rereadOf(ctx), async () => ask(await resolve()));

  const wait = async (
    selector: string,
    options: WaitOptions | undefined,
    fallback: ActionabilityState,
  ): Promise<ElementSnapshot> => {
    const target = await resolve();
    lastUrl = target.url();
    const state = options?.state ?? fallback;
    // Only `actionable` reads `hitTarget`, so only it pays for moving the page — on every poll,
    // because a layout shift between two can carry the element back out of view.
    const query: QueryOptions = { reveal: state === 'actionable' };
    return awaitActionable({
      selector,
      url: lastUrl,
      state,
      timeoutMs: timeoutFor(options),
      clock: ctx.clock,
      signal: ctx.signal,
      snapshot: () => first(resolve, selector, query),
    });
  };

  return {
    url: () => lastUrl,
    waitFor: (selector, options) => wait(selector, options, 'actionable'),
    async click(selector, options): Promise<void> {
      await wait(selector, options, 'actionable');
      await (await resolve()).click(selector);
    },
    async type(selector, text, options): Promise<void> {
      await wait(selector, options, 'actionable');
      const plain = told(text, ctx, state);
      await (await resolve()).type(selector, plain);
    },
    async fill(selector, text, options): Promise<void> {
      await wait(selector, options, 'actionable');
      const target = await resolve();
      await target.clear(selector);
      await target.type(selector, told(text, ctx, state));
    },
    async select(selector, values, options): Promise<void> {
      await wait(selector, options, 'actionable');
      await (await resolve()).select(selector, values);
    },
    // `actionable`, like `click`: focus moved to a hidden or disabled control is focus the page
    // will not keep, and the chord that follows lands on the body.
    async focus(selector, options): Promise<void> {
      await wait(selector, options, 'actionable');
      await (await resolve()).focus(selector);
    },
    // `async`, for `download()`'s reason: a third-party target that throws synchronously from a
    // promise-typed method must still reach the caller's `.catch()`.
    async press(chord): Promise<void> {
      await (await resolve()).press(chord);
    },
    // Through `resolve()`, so a FRAME handle reads the frame's own document.
    async accessibility(selector, options?: AccessibilityOptions): Promise<readonly AxNode[]> {
      // Screened, never `??`-defaulted alone: `NaN` is not nullish, and `slice(0, NaN)` is
      // `slice(0, 0)` — an empty answer that reads as "nothing matched" (`finiteCount`, core).
      const max = finiteCount(
        'page.accessibility()',
        'max',
        options?.max ?? DEFAULT_ACCESSIBILITY_MAX,
        1,
      );
      return await read((target) => target.accessibility(selector, max));
    },
    // Resolved through `resolve()` like every other verb, which is what makes a FRAME's `query`
    // read the frame's document: `resolve` is `resolveChild` there, and both drivers override
    // `query` on the frame target. A forward that reached for a captured page target instead
    // would be the same defect `clear` had.
    async query(selector): Promise<readonly ElementSnapshot[]> {
      return await read((target) => target.query(selector));
    },
    async values(selector): Promise<readonly ElementValue[]> {
      // `resolve()` and not `this.query(…)`: a caller who destructures — `const { values } = page`
      // — loses `this`, and a projection of the read above must not depend on how it was reached.
      return (await read((target) => target.query(selector))).map(toValue);
    },
    async text(selector): Promise<string> {
      const found = await read((target) => target.query(selector ?? ROOT_SELECTOR));
      return found[0]?.text ?? '';
    },
    async html(): Promise<string> {
      return safeHtml(await read((target) => target.content()), ctx.secrets);
    },
    async count(selector): Promise<number> {
      return (await read((target) => target.query(selector))).length;
    },
    async evaluate(expression): Promise<unknown> {
      return (await resolve()).evaluate(expression);
    },
    frame(nameOrSelector): ScrapeFrame {
      // The resolver, not the frame. Every call through the returned handle runs this again, so
      // a handle taken before a re-navigation addresses the CURRENT frame with that name and
      // never a detached one — the trap `frameLocator`-style handles set for every caller.
      const resolveChild = async (): Promise<ScrapeTarget> => {
        const budget = deadline(ctx.clock, ctx.defaultTimeoutMs);
        for (;;) {
          const parent = await resolve();
          const found = (await parent.frames()).find(
            (ref) =>
              ref.name === nameOrSelector ||
              ref.selector === nameOrSelector ||
              ref.url === nameOrSelector,
          );
          if (found !== undefined) return found.target;
          if (budget.expired()) {
            throw selectorMissing(nameOrSelector, parent.url(), ctx.defaultTimeoutMs);
          }
          await ctx.clock.sleep(Math.min(50, budget.remainingMs()), ctx.signal);
        }
      };
      return frameOver(resolveChild, ctx, state, lastUrl);
    },
  };
}

/**
 * Refused BEFORE the navigation, not reported after it. An `allowHosts` consulted afterwards is a
 * log line about a request that already left the container.
 */
async function guardNavigation(url: string, ctx: PageContext): Promise<void> {
  const decision = hostDecision(url, ctx.allowHosts);
  if (!decision.allowed) throw hostBlocked(url, ctx.allowHosts);
  await ctx.robots?.assertAllowed(url);
}

export const pageOverTarget = (target: ScrapeTarget, ctx: PageContext): Required<ScrapePage> =>
  pageOver(target, ctx, { tainted: false });

/**
 * A driver's page as a run is handed it. One written for 33.4 lacks the verbs `ScrapePage` leaves
 * optional: it is given a refusal for each that acts, and lists no dialog. Beside the page, never
 * written into it: it may be frozen, or answer one of them from a getter. Every method is called on
 * the page itself, which is where a class keeps its private fields.
 */
export const asRunPage = (page: ScrapePage, driver: string): Required<ScrapePage> => {
  const { popup, answerDialogs, dialogs, dialogsDropped } = page;
  if (popup && answerDialogs && dialogs && dialogsDropped) return page as Required<ScrapePage>;
  const verbs = {
    popup: popup?.bind(page) ?? (async () => Promise.reject(targetIncomplete(driver, 'popup'))),
    answerDialogs:
      answerDialogs?.bind(page) ??
      (() => {
        throw targetIncomplete(driver, 'answerDialogs');
      }),
    dialogs: dialogs?.bind(page) ?? (() => []),
    dialogsDropped: dialogsDropped?.bind(page) ?? (() => 0),
  };
  // What a body that spreads its page is given: what is the page's own, and all four of these, its
  // class's too. By name: each read goes to the page, and what a getter answers is not asked before.
  const isOwn = Object.prototype.propertyIsEnumerable;
  const names = Reflect.ownKeys(page).filter((key) => isOwn.call(page, key));
  const copy = { ...Object.fromEntries(names.map((key) => [key, undefined])), ...verbs };
  return new Proxy(copy as Required<ScrapePage>, {
    get(held, key) {
      if (Object.hasOwn(verbs, key)) return Reflect.get(held, key);
      const theirs: unknown = Reflect.get(page, key);
      return typeof theirs === 'function' ? theirs.bind(page) : theirs;
    },
  });
};

/** `close()` answers the same promise twice and swallows its failure: a tab that is gone is closed. */
function tabOver(target: ScrapeTarget, ctx: PageContext, state: PageState): ScrapeTab {
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    ctx.onActivity?.();
    // Begun in there: a target that throws before it has a promise is as closed as one that rejects.
    closing ??= Promise.try(() => target.close()).catch(() => undefined);
    return closing;
  };
  return { ...pageOver(target, ctx, state), close, [Symbol.asyncDispose]: close };
}

function pageOver(target: ScrapeTarget, ctx: PageContext, state: PageState): Required<ScrapePage> {
  const frame = frameOver(() => Promise.resolve(target), ctx, state, target.url());
  // The page-level verbs hold their target rather than resolving it, so they skip `watched()` —
  // and a minutes-long capture or cookie read then looked like a dead browser to the watchdog.
  // Every one that reaches the browser goes through this instead.
  const reported = (): ScrapeTarget => {
    ctx.onActivity?.();
    return target;
  };
  const capture = async (
    kind: 'screenshot' | 'pdf',
    options: CaptureRequest | PdfRequest | undefined,
  ): Promise<Uint8Array> => {
    // The leak nobody remembers: a screenshot of a filled login form IS the password, in pixels,
    // in object storage, forever. Refused rather than masked — a mask over pixels is a guess
    // about layout, and `page.html()` already gives a redacted artifact that is exact.
    if (state.tainted) throw secretExposed(kind, target.url());
    // The ONE place a capture request is built, so the framing rule is checked once for every
    // driver rather than three times with three chances to disagree. After the secret guard, which
    // is the stronger refusal: a tainted page must not be told its rectangle is fine.
    assertCaptureFraming(kind, options ?? {});
    const request: CaptureOptions = {
      fullPage: options?.fullPage,
      ...(options?.clip === undefined ? {} : { clip: options.clip }),
    };
    if (kind === 'screenshot') return reported().screenshot(request);
    // The layout is checked here too, for the framing's reason: once, before any driver.
    const layout = pdfLayoutOf(options ?? {});
    return reported().pdf({ ...request, ...layout });
  };
  return {
    ...frame,
    // The DOCUMENT's URL is asked of the target, never of the frame's cached `lastUrl`. `ScrapeFrame`
    // resolves its target asynchronously and `url()` is synchronous, so a child frame can only ever
    // answer from a cache refreshed on its last wait — but the page HOLDS its target, so it has no
    // such excuse. Spreading `...frame` without this override made `page.url()` answer the seed
    // (`about:blank`) after every `goto`, which is what `x shot` reported as `finalUrl`.
    url: () => target.url(),
    async goto(url, options): Promise<void> {
      await guardNavigation(url, ctx);
      await ctx.pace?.(ctx.signal);
      ctx.onActivity?.();
      ctx.usage?.navigation();
      await target.goto(url, {
        timeoutMs: options?.timeout ?? ctx.defaultTimeoutMs,
        signal: ctx.signal,
      });
    },
    screenshot: (options) => capture('screenshot', options),
    pdf: (options) => capture('pdf', options),
    // `async`, and that is the whole point of the keyword here: `ScrapeTarget` is the seam a third
    // party implements, and a driver that THROWS from its promise-typed `download()` would escape
    // past this page's caller `.catch()` if the forward were a bare arrow.
    async download(options?: DownloadRequest): Promise<ScrapeDownloadFile> {
      return await reported().download({
        timeoutMs: options?.timeout ?? ctx.defaultTimeoutMs,
        signal: ctx.signal,
      });
    },
    async popup(options?: PopupRequest): Promise<ScrapeTab> {
      const from = reported();
      if (from.popup === undefined) throw targetIncomplete(from.driver, 'popup');
      const opened = await from.popup({
        timeoutMs: options?.timeout ?? ctx.defaultTimeoutMs,
        signal: ctx.signal,
      });
      return tabOver(opened, ctx, state);
    },
    answerDialogs(answers: DialogAnswers): void {
      if (target.answerDialogs === undefined) {
        throw targetIncomplete(target.driver, 'answerDialogs');
      }
      const { prompt } = answers;
      if (typeof prompt === 'object') told(prompt.accept, ctx, state);
      target.answerDialogs(resolveDialogAnswers(answers));
    },
    dialogs: () => safeDialogs(target.dialogs?.entries() ?? [], ctx.secrets),
    dialogsDropped: () => target.dialogs?.dropped ?? 0,
    // `async`, for `download()`'s reason: `ScrapeTarget` is the seam a third party implements, and
    // a driver that throws synchronously from a promise-typed method would escape `.catch()`.
    async offline(enabled: boolean): Promise<void> {
      await reported().setOfflineMode(enabled);
    },
    // `async`, for `offline()`'s reason: a driver that throws synchronously from a promise-typed
    // method would escape the caller's `.catch()`.
    async colorScheme(scheme: ColorScheme): Promise<void> {
      await reported().setColorScheme(scheme);
    },
    // `async`, for `offline()`'s reason.
    async prepare(expression: string): Promise<void> {
      await reported().prepare(expression);
    },
    cookies: (): Promise<readonly ScrapeCookie[]> => reported().cookies(),
    session: () => reread(rereadOf(ctx), async () => reported().session()),
    // The app's own statement that work is happening on a channel this page cannot see — its own
    // CDP session, a long warm-up. The watchdog's clock only: no usage is counted, because no
    // navigation or request was made through the framework.
    activity: (): void => {
      ctx.onActivity?.();
    },
    // Redacted BY VALUE on the way out, the same pass `html()` makes. A console line and a request
    // URL are two of the four surfaces `secrets.ts` names, and neither had a redaction caller: a
    // login endpoint fetched with the password in its query string, or a site that logs the
    // credential it rejected, put the value in `page.network()` and `page.console()` verbatim —
    // and from there into `saveFailureArtifact`'s stored report.
    console: () => safeConsole(target.console.entries(), ctx.secrets),
    pageErrors: () => safePageErrors(target.pageErrors.entries(), ctx.secrets),
    network: () => safeNetwork(target.network.entries(), ctx.secrets),
    networkDropped: () => target.network.dropped,
    pageErrorsDropped: () => target.pageErrors.dropped,
  };
}
