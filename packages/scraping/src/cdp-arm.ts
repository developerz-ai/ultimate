// Everything `cdpTarget()` arms on the page BEFORE its first navigation, plus the readers that turn
// the library's `unknown` event payloads into ring entries.
//
// Split out of `cdp-target.ts` on 2026-09-19 for one reason: that file stood at 478 lines against
// the 500-line ceiling, and the three verbs `press`/`focus`/`accessibility` did not fit under it.
// Since 31.0.0 an allowed request is released only after `browser-dial.ts` screens a
// wildcard-admitted name's addresses.

import type { SleepClock } from '@ultimat3/core';
import { resolveDialHost } from '@ultimat3/core/outbound';
import { type BrowserDialScreen, browserDialRefusal } from './browser-dial';
import type {
  CdpBrowserLike,
  CdpBrowserSessionLike,
  CdpPageLike,
  CdpRequestLike,
  CdpSessionLike,
} from './cdp-port';
import type { ProxyCredentials } from './cdp-proxy-auth';
import { answerProxyChallenges } from './cdp-proxy-auth';
import type { TabWatch } from './cdp-site-tabs';
import { watchSiteTabs } from './cdp-site-tabs';
import type { InterceptRules } from './intercept';
import { interceptVerdict, refusalEntry } from './intercept';
import type { HostResolve } from './pinned-host';
import type {
  ConsoleLine,
  ConsoleRing,
  NetworkRing,
  PageError,
  PageErrorRing,
  ResourceType,
} from './rings';
import { clamped, pageErrorEntry, RESOURCE_TYPES } from './rings';
import type { DocumentWatch } from './robots-watch';

/**
 * What the DNS screen reads (`browser-dial.ts`). `resolve` defaults to `Bun.dns`, the one the HTTP
 * leg uses; `proxied` is true when the session dials through an exit, which resolves names itself.
 */
export interface CdpDialInit {
  readonly resolve?: HostResolve | undefined;
  readonly proxied?: boolean | undefined;
}

/** What `armBrowser()` reads beside the two rules `arm()` shares with it. */
export interface CdpWatchInit {
  /**
   * Told of every top-level document any tab loads: `goto()`'s own, a click's, a form's, a popup's,
   * and each hop of a redirect. Never an `<iframe>`, which is a part of the page that embeds it.
   */
  readonly onDocument?: DocumentWatch | undefined;
  /** What the session's exit asks for, on a browser this driver launched. No site is sent it. */
  readonly proxyAuth?: ProxyCredentials | undefined;
}

/** What `arm()` reads: the page it subscribes to, the rules it judges by, the clock it stamps with. */
export interface CdpArmInit extends CdpDialInit {
  readonly page: CdpPageLike;
  readonly rules: InterceptRules;
  readonly clock: SleepClock;
}

const dialScreen = (init: CdpDialInit & { readonly rules: InterceptRules }): BrowserDialScreen => ({
  allowHosts: init.rules.allowHosts,
  resolve: init.resolve ?? resolveDialHost,
  proxied: init.proxied === true,
});

/**
 * Release or refuse, after the DNS screen when there is one. Synchronous when nothing needs
 * resolving — an exact rule's request leaves on the event's own tick, as before this screen.
 * A refusal is a `host` refusal: the name was admitted, the address it answers is not.
 */
const screened = (
  url: string,
  screen: BrowserDialScreen,
  release: () => void,
  refuse: () => void,
): void => {
  const pending = browserDialRefusal(url, screen);
  if (pending === undefined) {
    release();
    return;
  }
  pending.then((refused) => (refused ? refuse() : release()), refuse);
};

const asResourceType = (raw: string): ResourceType =>
  (RESOURCE_TYPES as readonly string[]).includes(raw) ? (raw as ResourceType) : 'other';

/** The library's event payloads are `unknown` here — read structurally, never cast. */
const asRequest = (payload: unknown): CdpRequestLike | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const candidate = payload as Partial<CdpRequestLike>;
  return typeof candidate.url === 'function' && typeof candidate.abort === 'function'
    ? (candidate as CdpRequestLike)
    : undefined;
};

/**
 * CDP's console levels, mapped onto this package's five. `warning` is the library's spelling of
 * `warn`, `verbose` of `debug`, and everything structural (`table`, `startGroup`, `dir`) is a log
 * line with a shape — never its own level, because `ConsoleLine.level` is what an author filters on.
 */
const CONSOLE_LEVELS: Readonly<Record<string, ConsoleLine['level']>> = {
  error: 'error',
  assert: 'error',
  warning: 'warn',
  warn: 'warn',
  info: 'info',
  debug: 'debug',
  verbose: 'debug',
};

/**
 * `Object.hasOwn`, never the read alone: the type word arrives off the WIRE, so
 * `CONSOLE_LEVELS['__proto__']` answered `Object.prototype` and `['constructor']` the `Object`
 * function — neither of which a `?? 'log'` fallback can rescue, because neither is `undefined`.
 * `ConsoleLine.level` would then hold a value its own type says is one of five words, so the
 * `level === 'error'` filter this ring exists for matched nothing and `JSON.stringify` dropped
 * the field from a snapshot outright. Lowercasing is not the guard: `__proto__` and `constructor`
 * are already lowercase. Same discriminator as `packages/flags/src/subject.ts`.
 */
const consoleLevel = (type: string): ConsoleLine['level'] => {
  const word = type.toLowerCase();
  return Object.hasOwn(CONSOLE_LEVELS, word) ? (CONSOLE_LEVELS[word] ?? 'log') : 'log';
};

/**
 * Reads a string out of somebody else's event payload, calling an accessor THROUGH ITS OWNER.
 *
 * `HTTPRequest.method()` and `ConsoleMessage.type()`/`.text()` read `this` — they are methods on
 * the library's own objects, not closures over a value. Handing the bare function to a helper
 * (`readString(request.method)`) drops the receiver, so the accessor answers against `undefined`:
 * on one build that throws inside the interception handler, on another it answers wrong.
 */
export const readStringFrom = (owner: unknown, key: string): string | undefined => {
  if (typeof owner !== 'object' || owner === null) return undefined;
  const value = (owner as Record<string, unknown>)[key];
  if (typeof value === 'string') return value;
  if (typeof value !== 'function') return undefined;
  const answer = (value as (this: unknown) => unknown).call(owner);
  return typeof answer === 'string' ? answer : undefined;
};

/**
 * A `pageerror` payload, read defensively — never cast, and never assumed to be an `Error`.
 *
 * `readStringFrom`, the same reader the console handler uses, because the payload has the same
 * problem: `message` and `stack` are an own property on one build and an accessor on another, and
 * a schema parse cannot call an accessor. A page can also `throw 'a string'` or throw a frozen
 * object with no `message` at all — both reach here, and both are recorded as SOMETHING having
 * thrown, because an entry with a poor message is still the difference between "the island threw"
 * and silence.
 */
const readPageError = (payload: unknown, at: number): PageError => {
  if (typeof payload === 'string') return pageErrorEntry({ message: payload, at });
  return pageErrorEntry({
    message: readStringFrom(payload, 'message') ?? '',
    stack: readStringFrom(payload, 'stack'),
    at,
  });
};

/**
 * Everything `arm()` writes into. Named rather than positional: three rings of near-identical
 * type plus a latch is a call site nobody can read, and swapping two of them is a mistake the
 * compiler cannot catch.
 */
export interface CdpSinks {
  readonly network: NetworkRing;
  readonly console: ConsoleRing;
  readonly pageErrors: PageErrorRing;
  readonly crashed: { value: string | undefined };
}

/**
 * Interception is armed BEFORE the first navigation and refuses at the request, not after the
 * response — an `allowHosts` that reported afterwards would be a log line about bytes that
 * already left the container.
 */
export async function arm(init: CdpArmInit, sinks: CdpSinks): Promise<void> {
  const { network, console: console_, pageErrors, crashed } = sinks;
  const screen = dialScreen(init);
  await init.page.setRequestInterception(true);
  init.page.on('request', (payload) => {
    const request = asRequest(payload);
    if (request === undefined) return;
    const url = request.url();
    const type = asResourceType(request.resourceType());
    // The METHOD the browser is actually sending. Recording every request as a GET made
    // `page.network()` — which `X_SCRAPE_HTTP_FAILED`'s own fix line tells the reader to open —
    // misreport every POST and PUT the page made.
    const method = readStringFrom(request, 'method') ?? 'GET';
    const verdict = interceptVerdict(url, type, init.rules);
    const at = init.clock.now().getTime();
    // Caught, never floated: both reject when the target closed mid-request (and on any other
    // protocol error), and a floated rejection is one Bun ends the process on. The request is
    // already recorded; there is nothing left to do for a target that is gone.
    const refuse = (reason: 'host' | 'blocked'): void => {
      network.push(refusalEntry(url, type, reason, at, method));
      request.abort().catch(() => undefined);
    };
    if (verdict !== 'allow') {
      refuse(verdict);
      return;
    }
    screened(
      url,
      screen,
      () => {
        network.push({ method, url: clamped(url), resourceType: type, at });
        request.continue().catch(() => undefined);
      },
      () => refuse('host'),
    );
  });
  init.page.on('console', (payload) => {
    console_.push({
      level: consoleLevel(readStringFrom(payload, 'type') ?? ''),
      // Clamped: the ring bounds the count, and one `console.log(JSON.stringify(state))` is megabytes.
      text: clamped(readStringFrom(payload, 'text') ?? ''),
      at: init.clock.now().getTime(),
    });
  });
  /**
   * The page threw and nothing caught it. THE gap this ring closes: a screenshot of an island
   * that threw during hydration is a picture of the server-rendered markup, indistinguishable
   * from a page that worked — and `console` does not carry it, because throwing calls no console
   * method. Subscribed here, beside the others, so a target is observing before its first
   * navigation: an exception raised during load has no second chance to be recorded.
   *
   * NOT the same event as `error` below, and the difference is the whole reason this is a
   * separate handler: puppeteer's `pageerror` is "an uncaught exception happens within the page"
   * and its `error` is "the page crashes" (`PageEvent.PageError` / `PageEvent.Error`). One is the
   * app being broken and the session is fine; the other is the tab being gone. Recording a
   * `pageerror` into `crashed` would make every scrape of a page with one bad island answer
   * X_SCRAPE_PAGE_CRASHED — a code registered `terminal` — for a page still perfectly usable.
   */
  init.page.on('pageerror', (payload) => {
    pageErrors.push(readPageError(payload, init.clock.now().getTime()));
  });
  // A renderer that dies must be a CODE, not a hang: every later call answers X_SCRAPE_PAGE_CRASHED
  // instead of waiting out its own timeout against a tab that is gone.
  init.page.on('error', (payload) => {
    crashed.value = readStringFrom(payload, 'message') ?? 'renderer crashed';
  });
}

/** A `Fetch.requestPaused` payload, read structurally — the fields the verdict needs, or nothing. */
interface PausedRequest {
  readonly requestId: string;
  readonly frameId: unknown;
  readonly resourceType: string;
  readonly url: string;
  readonly method: string;
}

const asPaused = (payload: unknown): PausedRequest | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const event = payload as Record<string, unknown>;
  const request = event['request'];
  if (typeof request !== 'object' || request === null) return undefined;
  const { url, method } = request as Record<string, unknown>;
  const { requestId, resourceType, frameId } = event;
  if (typeof requestId !== 'string' || typeof url !== 'string') return undefined;
  return {
    requestId,
    frameId,
    url,
    resourceType: typeof resourceType === 'string' ? resourceType : 'Other',
    method: typeof method === 'string' ? method : 'GET',
  };
};

/**
 * Whether `frameId` is a whole tab, and not a frame inside one or a page Chrome loads ahead of a
 * click (`prerender`). A tab's main frame carries its target's own id, on Chrome 159; `getTargets`
 * and not `getTargetInfo`, which does not know a popup before something listed it. A browser that
 * will not say is `false`: the watch may miss a page and never accuses a frame.
 */
const isTab = async (session: CdpSessionLike, frameId: unknown): Promise<boolean> => {
  const answer = await session.send('Target.getTargets').catch(() => undefined);
  const targets = (answer as { targetInfos?: unknown } | undefined)?.targetInfos;
  if (typeof frameId !== 'string' || !Array.isArray(targets)) return false;
  return (targets as readonly Record<string, unknown>[]).some(
    (target) =>
      target?.['targetId'] === frameId &&
      target['type'] === 'page' &&
      target['subtype'] !== 'prerender',
  );
};

/**
 * What `armBrowser` asks about a response before releasing it — `cdp-download.ts`'s capture.
 * Answers `true` when it released the response ITSELF (fulfilled or failed it), so this file must
 * not continue it a second time.
 */
export type ResponseHook = (paused: unknown, session: CdpSessionLike) => Promise<boolean>;

/** The request id of a RESPONSE-stage pause — one carrying a status — or nothing. */
const responseStage = (payload: unknown): string | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { requestId, responseStatusCode } = payload as Record<string, unknown>;
  return typeof requestId === 'string' && typeof responseStatusCode === 'number'
    ? requestId
    : undefined;
};

/**
 * `allowHosts` and `block` on EVERY target the browser opens. Page-level interception (`arm`)
 * covers the one page this package created; a popup — `window.open`, a `target=_blank` link — is
 * a new target it never sees, and on Chrome 150 a scraped page's `window.open` to an off-list host
 * reached that host. Browser-level `Fetch` pauses those requests too, and the same
 * `interceptVerdict` decides them. The page's own requests are decided at the page first, so an
 * allowed one is continued here as well and a refused one never arrives: one ring entry each.
 *
 * Enabled BEFORE the first navigation; a browser that refuses `Fetch.enable` rejects here, and
 * `driver-cdp.ts`'s `opened()` closes it — a session whose rule would hold on one tab is refused.
 */
export async function armBrowser(
  init: CdpDialInit &
    CdpWatchInit & {
      readonly browser: CdpBrowserLike;
      readonly rules: InterceptRules;
      readonly clock: SleepClock;
    },
  network: NetworkRing,
  responses?: ResponseHook,
  watch?: TabWatch,
): Promise<CdpBrowserSessionLike> {
  const screen = dialScreen(init);
  const session = await init.browser.target().createCDPSession();
  const tabs = watch === undefined ? undefined : await watchSiteTabs(session, watch);
  session.on('Fetch.requestPaused', (payload) => {
    // A RESPONSE-stage pause is a request this handler already released at the request stage;
    // it is asked of the hook (a download's body is readable only now) and released, never judged.
    const responseOf = responseStage(payload);
    if (responseOf !== undefined) {
      const release = (): void => {
        session.send('Fetch.continueRequest', { requestId: responseOf }).catch(() => undefined);
      };
      (responses === undefined ? Promise.resolve(false) : responses(payload, session)).then(
        (released) => {
          if (!released) release();
        },
        release,
      );
      return;
    }
    const paused = asPaused(payload);
    if (paused === undefined) return;
    const type = asResourceType(paused.resourceType.toLowerCase());
    const verdict = interceptVerdict(paused.url, type, init.rules);
    const requestId = { requestId: paused.requestId };
    const at = init.clock.now().getTime();
    // Caught, never floated, for `arm`'s reason: the target may be gone by the time this answers.
    const refuse = (reason: 'host' | 'blocked'): void => {
      network.push(refusalEntry(paused.url, type, reason, at, paused.method));
      session
        .send('Fetch.failRequest', { ...requestId, errorReason: 'BlockedByClient' })
        .catch(() => undefined);
    };
    if (verdict !== 'allow') {
      refuse(verdict);
      return;
    }
    screened(
      paused.url,
      screen,
      () => {
        const go = (): void => {
          session.send('Fetch.continueRequest', requestId).catch(() => undefined);
        };
        // A tab the site just opened waits for its answers to be in place (`cdp-site-tabs.ts`).
        const arming = type === 'document' ? tabs?.ready(paused.frameId) : undefined;
        if (arming === undefined) go();
        else arming.then(go, go);
        const { onDocument } = init;
        if (onDocument === undefined || type !== 'document') return;
        void isTab(session, paused.frameId).then((tab) => {
          if (tab) onDocument(paused.url);
        });
      },
      () => refuse('host'),
    );
  });
  if (init.proxyAuth !== undefined) answerProxyChallenges(session, init.proxyAuth);
  await session.send('Fetch.enable', {
    ...(init.proxyAuth === undefined ? {} : { handleAuthRequests: true }),
    patterns: [
      { urlPattern: '*' },
      // Documents only: a download is a navigation Chrome turns into a file, and pausing every
      // subresource's response too would cost each image and script a round trip for nothing.
      ...(responses === undefined
        ? []
        : [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Response' }]),
    ],
  });
  return session;
}
