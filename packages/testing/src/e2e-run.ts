// One e2e run: the app spawned, ONE browser opened, one browser context per test FILE installed as
// the `page` fixture (`e2e-file-context.ts`), a deploy wired as a restart of the app, a hung or
// deployed-under browser relaunched before the next test, and everything released after the last. The preload (`e2e-preload.ts`) is this with Bun's own
// hooks and the real app and browser; a test is this with doubles, which is how it is measured.

import { finiteCount } from '@ultimat3/core';
import { LAUNCHED_CLOSE_MS } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import { E2E_BROWSER_OPEN_MS } from './cdp-browser';
import type { E2eApp } from './e2e-app';
import { E2E_APP_STOP_MS } from './e2e-app';
import { publishE2eRun, republishE2eBrowser } from './e2e-browser-handle';
import type { E2eDriverOptions } from './e2e-driver';
import type { PrepareContext } from './e2e-file-context';
import { E2E_FILE_CONTEXT_MS, fileContexts } from './e2e-file-context';
import type { AxTreeRequest, E2eBrowserPage } from './e2e-page';
import { answersWithin } from './e2e-probe';
import { followingSession, followingTab } from './e2e-run-session';
import { setFailureContext } from './failure-context';

/** How long a live browser gets to answer `1` before it is declared hung and relaunched. */
export const PROBE_MS = 5_000;

/**
 * The browser, or the app stopped: a browser that would not open left the spawned `x dev` child
 * running after the suite gave up — `cdp-browser.ts`'s own open-or-release shape, one level up.
 */
export async function openOrStop<T>(
  app: { stop(): Promise<void> },
  open: () => Promise<T>,
): Promise<T> {
  try {
    return await open();
  } catch (error) {
    await app.stop().catch(() => undefined);
    throw error;
  }
}

export interface E2eRunDeps {
  readonly app: E2eApp;
  readonly openBrowser: () => Promise<E2eBrowser>;
  readonly install: (options: E2eDriverOptions) => () => void;
  /** Bun's, in the preload: the second argument is the hook's deadline, never left to the 5 s default. */
  readonly beforeEach: (hook: () => Promise<void>, timeoutMs: number) => void;
  readonly afterAll: (hook: () => Promise<void>, timeoutMs: number) => void;
  /** `file-boundary.ts`'s, in the preload: called as each test file after the first loads. */
  readonly onFileBoundary: (hook: () => void) => void;
  /** Run on every new browser context before a test reads it: the preload seeds the zone cookie. */
  readonly prepareContext?: PrepareContext | undefined;
  readonly probeMs?: number | undefined;
}

export async function startE2eRun(deps: E2eRunDeps): Promise<void> {
  const probeMs = finiteCount('startE2eRun', 'probeMs', deps.probeMs ?? PROBE_MS, 1);
  const { app } = deps;
  let builds = 0;
  // A deploy leaves the browser holding the OLD build's state: a SharedWorker whose socket went
  // down with the restart and is now deep in its reconnect backoff, and tabs rendered by the old
  // build. The test that deployed asserts on exactly that; the NEXT test must not inherit it.
  let deployed = false;
  let closing = false;
  // A file context no test has run in yet: its `beforeAll`'s setup (a viewport, the network cut on
  // purpose) is the first test's to read, so the per-test reset starts from its SECOND test.
  let fresh = false;
  // THE deploy: `update()`, `deploy.newBuild()` and `e2eApp().restart(env)` all come here, so no
  // door restarts the app and leaves the old build's browser to the next test.
  const deploy = async (env?: Readonly<Record<string, string>>): Promise<void> => {
    deployed = true;
    await app.restart(env);
  };
  const newBuild = (): Promise<void> => {
    builds += 1;
    return deploy({ BUILD_ID: `e2e-build-${String(builds)}-${String(Date.now())}` });
  };
  let browser = await openOrStop(app, deps.openBrowser);
  // A relaunch in flight, started at a file boundary; its failure, or undefined. Never rejects.
  let relaunching: Promise<unknown> | undefined;
  // What a call through `e2eBrowser()` waits for: the relaunch, then the file switch. A failure of
  // either is THAT call's refusal — never a fall back to the browser's first tab, another profile,
  // where a `beforeAll` would set up a file nobody runs. The next `beforeEach` relaunches.
  const pendingWork = async (): Promise<void> => {
    const relaunchFailed = await relaunching;
    if (relaunchFailed !== undefined) throw relaunchFailed;
    const switchFailed = await files.settled();
    if (switchFailed !== undefined) throw switchFailed;
  };
  // ONE session for the run, forwarding to the current browser after any relaunch in flight: a
  // file's `beforeAll` and an app's fixtures capture it once (`e2e-run-session.ts`).
  const session = followingSession({
    now: () => browser.session,
    settled: async () => {
      await pendingWork();
      return browser.session;
    },
  });
  // `e2eBrowser().page` is the FILE's tab, never the browser's first: that one is another profile.
  // Followed, like the session: a `beforeAll` reaches it before the switch or relaunch has landed,
  // and every async call waits for it. The synchronous reads (`url()`, `targetId`, the console)
  // answer NOW — the tab before the switch until it lands; await a call first to read the file's.
  const page = followingTab({
    now: () => files.tab() ?? browser.page,
    settled: async () => {
      await pendingWork();
      return files.tab() ?? browser.page;
    },
  });
  const view = (): E2eBrowser => ({ ...browser, session, page });
  const files = fileContexts({
    prepare: deps.prepareContext,
    switched: () => {
      fresh = true;
      republishE2eBrowser(view());
    },
  });
  publishE2eRun({ browser: view(), app: { ...app, restart: deploy } });
  files.begin(browser);
  const opened = await files.settled();
  if (opened !== undefined) {
    await browser.close().catch(() => undefined);
    await app.stop().catch(() => undefined);
    throw opened;
  }
  // Between a relaunch's start and its new browser: the one in `browser` is being closed.
  let retiring = false;
  // A fresh browser on a fresh file context: what a deploy or a dead browser is owed.
  const relaunch = async (): Promise<unknown> => {
    deployed = false;
    retiring = true;
    try {
      await browser.close();
      browser = await deps.openBrowser();
    } finally {
      retiring = false;
    }
    files.forget();
    republishE2eBrowser(view());
    files.begin(browser);
    return files.settled();
  };
  // Synchronous, as each file loads, so it is in flight before the file's own `beforeAll`: the
  // switch, or — after a deploy in the last file — the relaunch, which the session then waits for.
  // A closing run opens nothing. A boundary while the browser is retiring is already paid: the
  // relaunch's own switch, opened on the NEW browser, is a fresh context — a switch begun here
  // would open on the browser being closed.
  deps.onFileBoundary(() => {
    if (closing || retiring) return;
    if (!deployed) {
      files.begin(browser);
      return;
    }
    relaunching = relaunch().catch((error: unknown) => error);
  });
  // Every test that fails from here on carries the app's log tail: the server's half of a failure
  // the browser can only report as "the row never arrived".
  setFailureContext(() => app.log());
  // Installed ONCE, over a page that delegates to whichever browser is current: an `e2eTest` body
  // is bound to its fixtures when the file DEFINES it, so reinstalling on a relaunch would leave
  // every test defined before it driving a closed browser.
  const tab = (): E2eBrowser['page'] => files.tab() ?? browser.page;
  const delegating = {
    url: () => tab().url(),
    goto: (url: string, options?: { readonly timeout?: number | undefined }) =>
      tab().goto(url, options),
    evaluate: (expression: string) => tab().evaluate(expression),
    click: (selector: string) => tab().click(selector),
    offline: (enabled: boolean) => tab().offline(enabled),
    accessibilityTree: (request: AxTreeRequest) => tab().accessibilityTree(request),
  };
  // The members the port declares OPTIONAL are read through getters, off whichever browser is
  // current: one this browser's page lacks stays absent here too, so `setViewport` and `pressKey`
  // refuse by name instead of calling a no-op, and a relaunch switches pages under tests already
  // bound to this one. Defined, not written as getters in the literal: an optional member typed
  // `| undefined` would change the port's public type for every implementer.
  const current: E2eBrowserPage = Object.defineProperties(delegating, {
    press: { enumerable: true, get: () => tab().press?.bind(tab()) },
    viewport: { enumerable: true, get: () => tab().viewport?.bind(tab()) },
    consoleMessages: { enumerable: true, get: () => tab().consoleMessages?.bind(tab()) },
    clearConsole: { enumerable: true, get: () => tab().clearConsole?.bind(tab()) },
  });
  const uninstall = deps.install({ page: current, baseUrl: app.base, newBuild });

  // A browser that stopped answering takes every later suite down with it, one call deadline per
  // call (run 8). So each test starts with a short probe, and a browser that fails it — or one a
  // deploy ran under — is closed and relaunched: the app is untouched, and the test gets a fresh
  // profile, a fresh SharedWorker and a fresh tab on the same origin.
  //
  // Deadlines are the designed lengths of the work, because Bun's 5 s default killed both hooks
  // mid-work: a relaunch cut short left its open in flight, assigned later over the next one's
  // browser and never closed; a close cut short as the run exited left the profile half-removed.
  //
  // A file switch the browser refused is the same dead browser: relaunched, never a refusal that
  // fails every later test. Within a file the tests share its context, so only what one test may
  // leave on the shared tab is put back: the network switch and the emulation, free when untouched.
  deps.beforeEach(
    async () => {
      if (relaunching !== undefined) {
        const failed = await relaunching;
        relaunching = undefined;
        if (failed !== undefined) throw failed;
      }
      const switched = (await files.settled()) === undefined;
      const alive = switched && !deployed && (await answersWithin(tab(), probeMs));
      if (alive) {
        if (fresh) {
          fresh = false;
          return;
        }
        await browser.session.offline(false);
        await files.tab()?.restoreEmulation?.();
        return;
      }
      const failed = await relaunch();
      fresh = false;
      if (failed !== undefined) throw failed;
    },
    probeMs + LAUNCHED_CLOSE_MS + E2E_BROWSER_OPEN_MS + 2 * E2E_FILE_CONTEXT_MS,
  );

  // The app's stop runs BESIDE the browser's close, never behind it: a last file with no tests
  // after a deploy leaves a relaunch in flight, and waiting it out first spent the hook's whole
  // budget before the app was stopped. The deadline holds that relaunch, its switch and the close.
  deps.afterAll(
    async () => {
      closing = true;
      setFailureContext(undefined);
      uninstall();
      const browserDone = (async () => {
        // A switch or relaunch the last boundary started finishes before its browser closes under it.
        await relaunching;
        await files.settled();
        await browser.close();
      })();
      await Promise.all([app.stop(), browserDone]);
    },
    2 * LAUNCHED_CLOSE_MS + E2E_BROWSER_OPEN_MS + 2 * E2E_FILE_CONTEXT_MS + E2E_APP_STOP_MS,
  );
}
