// The real browser driver: `localBrowser()` starts one in this container, `remoteBrowser()`
// ATTACHES to one somebody else started over a CDP URL.
//
// Attach is the PRIMARY production path, not an afterthought. Real deployments create a hardened
// browser elsewhere — a provider, a sidecar, a stealth build — and the app connects to it. Which
// is why `close()` here stops BOTH halves: the local connection and the remote session. A close
// that only disconnects leaves a browser somebody is billing for running until its provider times
// it out, and nobody attributes that bill to the run that caused it.
//
// The library is passed IN (`launcher`), never imported — see `cdp-port.ts` for why that seam is
// what keeps a puppeteer type out of the vocabulary and this package free of a dependency.

import type { Logger } from '@ultimat3/core';
import type { MoneyValue } from '@ultimat3/schema';
import type { CdpBrowserLike, CdpLauncherLike } from './cdp-port';
import type { ProxyCredentials } from './cdp-proxy-auth';
import type { CdpResolver } from './cdp-resolver';
import { acquireCdp } from './cdp-resolver';
import { cdpSocket } from './cdp-socket';
import { CDP_DRIVER, cdpTarget } from './cdp-target';
import { connectOptions } from './connect-options';
import { reread } from './document-replaced';
import type { ScrapeDriver, ScrapeSession, SessionInit } from './driver';
import { browserUnreachable, cdpAttachFailed, remoteRequired } from './error-throws';
import { egressUnsupported } from './error-throws-session';
import { isScrapeError } from './errors';
import type { ScrapeEventFields } from './events';
import { errorCode } from './failures';
import { httpOverFetch } from './http';
import { launchArgs } from './launch-args';
import { startLocal } from './local-launch';
import { pageOverTarget } from './page-over-target';
import { robotsWatch } from './robots-watch';
import type { ReceivedCookie } from './set-cookie';
import type { ScrapeTarget } from './target';
import { untilStopped } from './until-stopped';
import { endpointLabel, hasCredentials, splitCredentials, urlSecretValues } from './url-secrets';
import { createWedgeGuard, DEFAULT_GRACE_MS, quitWithin } from './watchdog';

export { CDP_DRIVER } from './cdp-target';

export interface BrowserOptions {
  /** `puppeteer` itself, or anything with the same two methods. */
  readonly launcher: CdpLauncherLike;
  /**
   * The exit every session of this driver dials when the run names none. A scrape's own
   * `egress(input)` — `SessionInit.proxy` — wins over it, per session.
   */
  readonly proxy?: string | undefined;
  /**
   * Extra launch/connect options, passed through — except `args`, which `localBrowser()` puts
   * BEFORE the exit's `--proxy-server` and screens for a second route (`launch-args.ts`).
   */
  readonly options?: Record<string, unknown> | undefined;
  /** How long a graceful `close()` may take before the process is killed. */
  readonly graceMs?: number | undefined;
  /**
   * The largest file `page.download()` takes off the wire, in bytes — `DEFAULT_MAX_DOWNLOAD_BYTES`
   * (25 MiB) when absent. Larger is never buffered: a declared length over it is left to Chrome,
   * an undeclared one is abandoned at the cap (`cdp-download.ts`).
   */
  readonly maxDownloadBytes?: number | undefined;
}

export interface LocalBrowserOptions extends BrowserOptions {
  readonly executablePath?: string | undefined;
  readonly headless?: boolean | undefined;
  /**
   * The user-data directory. Two runs sharing one is `X_SCRAPE_PROFILE_LOCKED`; a run that must
   * arrive as a NEW identity gets its own, which is what burning a session means on disk.
   */
  readonly profileDir?: string | undefined;
}

export interface RemoteBrowserOptions extends BrowserOptions {
  /**
   * The `webSocketDebuggerUrl` from `/json/version` or a provider's connect URL — or a
   * `CdpResolver`, for a browser rented PER SESSION: called once per `open()`, told the run's
   * exit, and its `release()` runs exactly once when the session ends. A fixed URL is one browser
   * already bound to one exit, so a run asking for another is `X_SCRAPE_EGRESS_UNSUPPORTED`.
   */
  readonly cdpUrl: string | CdpResolver;
}

/** What one session was opened WITH, decided before the browser exists. */
interface SessionWiring {
  /** The exit both legs dial: the run's, else the driver's. */
  readonly proxy: string | undefined;
  /** What THIS driver answers the exit's challenge with: a launched browser only. */
  readonly proxyAuth?: ProxyCredentials | undefined;
  /** What `close()` does once the browser is quit: the rental handed back, or the profile removed. */
  readonly release?: (() => Promise<void>) | undefined;
  readonly cost?: MoneyValue | undefined;
}

/**
 * Ends a browser no session owns yet, under the ceiling a session's own `close()` has: one that
 * would not open a page may not close either. Best effort, and it may never replace the failure
 * that caused it: that is the tab limit or the refused interception the reader needs.
 */
const abandon = (
  browser: CdpBrowserLike,
  init: SessionInit,
  options: BrowserOptions,
): Promise<void> =>
  quitWithin({
    clock: init.clock,
    graceMs: init.watchdog?.graceMs ?? options.graceMs ?? DEFAULT_GRACE_MS,
    quit: async () => browser.close(),
    kill: () => void browser.process?.()?.kill(9),
  }).catch(() => undefined);

/**
 * The page, its interception and its restored session — or a closed browser and the failure.
 * A throw from here is classified before it leaves: `newPage()` and `setRequestInterception()` are
 * outside `cdpTarget`'s own `guard()`, so a bare library `Error` would otherwise reach the job's
 * retry classifier with no code at all.
 */
async function opened(
  browser: CdpBrowserLike,
  init: SessionInit,
  options: BrowserOptions,
  wiring: SessionWiring,
  ended: () => unknown,
): Promise<ScrapeTarget> {
  try {
    // `cdpTarget` checks the page and browser for every verb it forwards to before arming anything;
    // a refusal there lands in the rollback below, which closes the browser this launched.
    const page = await browser.newPage();
    const target = await cdpTarget({
      page,
      browser,
      rules: init.rules,
      clock: init.clock,
      // Through an exit the EXIT resolves names, so the browser leg's DNS screen stands down — the
      // HTTP leg's rule, for the same reason (`browser-dial.ts`).
      proxied: wiring.proxy !== undefined,
      ended,
      maxDownloadBytes: options.maxDownloadBytes,
      // `--proxy-server` was handed the exit WITHOUT its userinfo: the challenge is answered here.
      proxyAuth: wiring.proxyAuth,
      onDocument: robotsWatch(init),
    });
    if (init.restore !== undefined) await target.restore(init.restore);
    return target;
  } catch (thrown) {
    await abandon(browser, init, options);
    throw isScrapeError(thrown) ? thrown : browserUnreachable(CDP_DRIVER, thrown);
  }
}

/**
 * The run's cancellation and the watchdog's, as ONE signal handed to every wait.
 *
 * The guard's abort half had no reader: both legs below were passed `init.signal`, so the
 * watchdog's only production effect was `kill()` — and `Browser.process()` answers `null` for a
 * browser obtained through `connect()`, which is `remoteBrowser()`, this file's primary path. A
 * wedge therefore killed nothing and aborted a signal nobody composed, and the blocked await on
 * the CDP socket stayed blocked past `ctx.signal` and past the watchdog. Verbatim incident #1 in
 * `watchdog.ts`, unfixed for the attach path until the composition below.
 */
const withWedgeSignal = (run: AbortSignal | undefined, guard: AbortSignal): AbortSignal =>
  run === undefined ? guard : AbortSignal.any([run, guard]);

/** The line a cookie the browser would not keep writes, at `debug`: its name, never its value. */
const COOKIE_REFUSED_EVENT = 'scrape.cookie.refused';

/**
 * The HTTP leg's cookies, into the browser's own jar: one call, one round trip. Chrome refuses a
 * whole `setCookies` over one entry it will not have (a `__Host-` name that breaks its rule), and a
 * browser reading the same response would have dropped that one alone. So a refused call is asked
 * again one by one, and costs that cookie; a browser that is GONE is reported by the jar read which
 * follows.
 */
async function keepCookies(
  browser: CdpBrowserLike,
  cookies: readonly ReceivedCookie[],
  logger: Logger,
): Promise<void> {
  const kept = await browser.setCookie?.(...cookies).then(
    () => true,
    () => false,
  );
  if (kept !== false) return;
  for (const cookie of cookies) {
    await browser.setCookie?.(cookie).catch(() => {
      logger.debug(COOKIE_REFUSED_EVENT, { cookie: cookie.name, domain: cookie.domain });
    });
  }
}

async function sessionOver(
  browser: CdpBrowserLike,
  init: SessionInit,
  options: BrowserOptions,
  wiring: SessionWiring,
): Promise<ScrapeSession> {
  // Acquire, then roll back on ANY throw — the shape `releaseBoot` uses in `packages/cli/src/
  // serve.ts`. Between the launch and the `WedgeGuard` below, nothing else holds this browser:
  // `runScrape`'s `finally { session.close() }` never runs for a session `open()` did not return,
  // so a tab limit, a refused interception or a restore that threw left a real Chrome process —
  // or a remote session somebody is billing for — running per attempt, unattributed.
  // Late-bound: the target is built before the guard that can end it. Until the guard exists no
  // fire can have happened, so a failure inside `opened()` keeps its own label.
  let ended = (): unknown => undefined;
  const opening = (): Promise<ScrapeTarget> =>
    opened(browser, init, options, wiring, () => ended());
  const target = await untilStopped(opening, init.signal).catch(async (thrown: unknown) => {
    // `opened()` closes the browser for a failure of its own; a stop leaves it waiting on one.
    if (init.signal?.aborted === true) await abandon(browser, init, options);
    throw thrown;
  });
  const guard = createWedgeGuard({
    clock: init.clock,
    what: `scrape "${init.name}"`,
    graceMs: init.watchdog?.graceMs ?? options.graceMs,
    idleMs: init.watchdog?.idleMs,
    // `close()` and NOT `disconnect()`, on BOTH drivers. Disconnecting ends the local half and
    // leaves the remote browser running until its provider times it out — a bill nobody
    // attributes to the run that caused it. An app that genuinely wants the remote session to
    // survive keeps its own handle and never hands it to a driver.
    quit: () => browser.close(),
    kill: () => {
      // The OS process, when there is one to reach. Killing it is what makes the socket a wedged
      // await is blocked on close, which is what turns an infinite wait into a catchable error.
      const child = browser.process?.();
      child?.kill(9);
    },
  });
  ended = () => (guard.fired ? guard.signal.reason : undefined);
  const onActivity = (): void => {
    guard.touch();
    init.onActivity?.();
  };
  const signal = withWedgeSignal(init.signal, guard.signal);
  return {
    driver: CDP_DRIVER,
    // The exit the browser was launched or attached with, handed back so the run's robots read
    // presents the SAME client identity to the origin the page loads from. `wiring.proxy` is what
    // the launch args and the HTTP leg below actually carry — the run's exit when it named one,
    // the driver's otherwise — and a reported exit that nothing dialled would be worse than none.
    ...(wiring.proxy === undefined ? {} : { proxy: wiring.proxy }),
    ...(wiring.cost === undefined ? {} : { browserCost: wiring.cost }),
    page: pageOverTarget(target, {
      clock: init.clock,
      allowHosts: init.rules.allowHosts,
      defaultTimeoutMs: init.timeoutMs,
      secrets: init.secrets,
      robots: init.robots,
      signal,
      onActivity,
      pace: init.pace,
      usage: init.usage,
    }),
    http: httpOverFetch({
      rules: init.rules,
      clock: init.clock,
      timeoutMs: init.timeoutMs,
      network: target.network,
      // Straight through to the live browser: the HTTP leg must see the cookies a login two calls
      // ago produced, and a snapshot taken at open time would be the logged-out one forever.
      // Read again when the page is between two documents, as the call after a login's click is.
      session: () =>
        reread({ clock: init.clock, timeoutMs: init.timeoutMs, signal }, () => target.session()),
      storeCookies: (cookies) => keepCookies(browser, cookies, init.logger),
      robots: init.robots,
      pace: init.pace,
      signal,
      onActivity,
      proxy: wiring.proxy,
      usage: init.usage,
      // The run's secrets, so the ONE thing this leg quotes from the site — the first 200 bytes
      // of a non-2xx body, in `X_SCRAPE_HTTP_FAILED`'s cause — cannot carry the password the
      // login endpoint echoed back. The bag was in scope here and unread.
      secrets: init.secrets,
    }),
    // Both halves, in order, and neither can throw: the browser is quit under its ceiling, THEN
    // the rental is handed back — a provider told "done" while the socket is still open bills the
    // tail to nobody. `release` is latched, so a second `close()` does nothing.
    close: async (): Promise<void> => {
      await guard.shutdown();
      await wiring.release?.();
    },
  };
}

/** The line a failed hand-back of a rented browser writes. Stable: alerts are keyed on it. */
const RELEASE_FAILED_EVENT = 'scrape.browser.release_failed';

/**
 * The resolver with its `release` WATCHED. `acquireCdp` swallows a rejected hand-back on purpose
 * — it runs on the way out of a run whose own outcome is the one the reader needs — and swallowed
 * silently, a browser its provider is still billing for left no line anywhere. The error's CODE
 * and the endpoint's scheme and host, nothing else: a provider's failure text quotes its connect
 * URL, and that URL is its access token. Rethrown, so `acquireCdp`'s contract is untouched.
 */
const watched =
  (resolver: CdpResolver, logger: Logger): CdpResolver =>
  async (request) => {
    const resolution = await resolver(request);
    if (resolution.release === undefined) return resolution;
    return {
      cdpUrl: resolution.cdpUrl,
      cost: resolution.cost,
      release: async (): Promise<void> => {
        try {
          await resolution.release?.();
        } catch (thrown) {
          const fields: ScrapeEventFields = {
            code: errorCode(thrown),
            driver: CDP_DRIVER,
            origin: endpointLabel(resolution.cdpUrl),
          };
          logger.warn(RELEASE_FAILED_EVENT, { ...fields });
          throw thrown;
        }
      },
    };
  };

/** The run's exit over the driver's, and its credential-bearing parts into the redaction set. */
function exitFor(init: SessionInit, options: BrowserOptions): string | undefined {
  const exit = init.proxy ?? options.proxy;
  if (exit !== undefined && hasCredentials(exit)) {
    for (const value of urlSecretValues(exit)) init.secrets?.conceal(value);
  }
  return exit;
}

/**
 * A browser in this container. `executablePath` is required by every puppeteer-core build — it
 * ships no browser — so it is passed through rather than guessed at.
 */
export function localBrowser(options: LocalBrowserOptions): ScrapeDriver {
  return {
    name: CDP_DRIVER,
    async open(init: SessionInit): Promise<ScrapeSession> {
      const launch = options.launcher.launch;
      if (launch === undefined) {
        throw remoteRequired('local browser: the launcher has no launch()');
      }
      const proxy = exitFor(init, options);
      const exit =
        proxy !== undefined && hasCredentials(proxy) ? splitCredentials(proxy) : undefined;
      // The userinfo never reaches the argument list: Chrome ignores it there, and an argument is
      // readable by every process on the box. `opened()` answers the challenge instead.
      const proxyArg = exit?.bare ?? proxy;
      // The caller's args FIRST and the exit appended after them, never a spread that lets one
      // replace the other: `{ args: ['--no-sandbox'] }` — every container deploy's — used to
      // overwrite the proxy flag, and the browser dialled direct while the session reported the exit.
      const { args: callerArgs, ...passthrough } = options.options ?? {};
      const args = launchArgs(callerArgs, proxyArg, init.rules.allowHosts);
      const { browser, forget } = await startLocal({
        launch: launch.bind(options.launcher),
        driver: CDP_DRIVER,
        signal: init.signal,
        end: (late) => abandon(late, init, options),
        options: {
          headless: options.headless ?? true,
          ...(options.executablePath === undefined
            ? {}
            : { executablePath: options.executablePath }),
          ...(options.profileDir === undefined ? {} : { userDataDir: options.profileDir }),
          ...passthrough,
          args,
          // AFTER the caller's spread, so `options: { pipe: false }` cannot undo it: Chrome's pipe,
          // never its WebSocket, which Bun's client misread under load (#1410).
          pipe: true,
        },
      });
      try {
        // The profile goes last, as a rental does: a browser still open would write it back.
        return await sessionOver(browser, init, options, {
          proxy,
          proxyAuth: exit && { username: exit.username, password: exit.password },
          release: forget,
        });
      } catch (thrown) {
        await forget();
        throw thrown;
      }
    },
  };
}

/** Attach to a browser somebody else started. The production path. */
export function remoteBrowser(options: RemoteBrowserOptions): ScrapeDriver {
  // At DECLARATION, before anything is rented: an option that picks the connection, or a header
  // the upgrade cannot carry, is the deploy's literal and every run would fail the same way.
  const { passthrough, headers } = connectOptions(options.options);
  return {
    name: CDP_DRIVER,
    async open(init: SessionInit): Promise<ScrapeSession> {
      const connect = options.launcher.connect;
      if (connect === undefined || options.cdpUrl === '') {
        throw remoteRequired(CDP_DRIVER);
      }
      // Refused BEFORE anything is rented or attached. A fixed URL is a browser that already
      // exists on whatever exit it was started with; attaching and dialling the HTTP leg through
      // the run's exit would be one session presenting two client identities.
      if (
        typeof options.cdpUrl === 'string' &&
        init.proxy !== undefined &&
        init.proxy !== options.proxy
      ) {
        throw egressUnsupported({
          driver: CDP_DRIVER,
          egress: init.proxy,
          reason: `remoteBrowser({ cdpUrl }) was given a fixed URL, and the browser behind it is already bound to ${
            options.proxy === undefined ? 'a direct connection' : endpointLabel(options.proxy)
          }`,
        });
      }
      const proxy = exitFor(init, options);
      const source =
        typeof options.cdpUrl === 'string' ? options.cdpUrl : watched(options.cdpUrl, init.logger);
      const acquired = await acquireCdp(source, {
        scrape: init.name,
        runId: init.runId,
        egress: proxy,
        signal: init.signal,
      });
      let socket: ReturnType<typeof cdpSocket> | undefined;
      // The socket FIRST: a browser that would not close, or a launcher that read a reply and then
      // refused, leaves it open to a browser this run hands back. Closed already, it stays so.
      const handBack = async (): Promise<void> => {
        socket?.transport.close();
        await acquired.release();
      };
      // From here the rental exists, and `runScrape`'s `finally` cannot hand back a session
      // `open()` never returned — so every throw below releases it first. `sessionOver` rolls the
      // BROWSER back on its own; this is the half only the resolver knows how to end.
      try {
        if (acquired.cdpUrl === '') throw remoteRequired(CDP_DRIVER);
        // A provider's connect URL is its access token. Into the run's secret set before the
        // attach, so not even the failure artifact of a run that died here can carry it.
        for (const value of urlSecretValues(acquired.cdpUrl)) init.secrets?.conceal(value);
        // The package's own socket, never `browserWSEndpoint`: that makes the library dial Bun's
        // WebSocket client, which misread an intact stream under load and dropped the connection
        // to a browser still running (#1410, `cdp-socket.ts`). It dials on the library's first send.
        socket = cdpSocket(acquired.cdpUrl, { headers, upgradeTimeoutMs: init.timeoutMs });
        let browser: CdpBrowserLike;
        try {
          const { transport } = socket;
          const attaching = (): Promise<CdpBrowserLike> =>
            connect.call(options.launcher, { ...passthrough, transport });
          browser = await untilStopped(attaching, init.signal);
        } catch (thrown) {
          if (init.signal?.aborted === true) throw init.signal.reason;
          // The library only heard "connection closed"; the socket knows the 401 or the refusal.
          throw cdpAttachFailed(acquired.cdpUrl, socket.failure() ?? thrown);
        }
        return await sessionOver(browser, init, options, {
          proxy,
          // No `proxyAuth`: the provider launched this browser, and answering its proxy is theirs.
          release: handBack,
          cost: acquired.cost,
        });
      } catch (thrown) {
        await handBack();
        throw thrown;
      }
    },
  };
}
