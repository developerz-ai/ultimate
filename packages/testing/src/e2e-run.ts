// One e2e run: the app spawned, ONE browser opened and installed as the `page` fixture, a deploy
// wired as a restart of the app, a hung or deployed-under browser relaunched before the next test,
// and everything released after the last. The preload (`e2e-preload.ts`) is this with Bun's own
// hooks and the real app and browser; a test is this with doubles, which is how it is measured.

import { finiteCount } from '@ultimat3/core';
import { LAUNCHED_CLOSE_MS } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import { E2E_BROWSER_OPEN_MS } from './cdp-browser';
import type { E2eApp } from './e2e-app';
import { E2E_APP_STOP_MS } from './e2e-app';
import { e2eBrowser, publishE2eRun, republishE2eBrowser } from './e2e-browser-handle';
import type { E2eDriverOptions } from './e2e-driver';
import type { AxTreeRequest, E2eBrowserPage } from './e2e-page';
import { answersWithin } from './e2e-probe';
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
  const newBuild = async (): Promise<void> => {
    deployed = true;
    builds += 1;
    await app.restart({ BUILD_ID: `e2e-build-${String(builds)}-${String(Date.now())}` });
  };
  let browser = await openOrStop(app, deps.openBrowser);
  publishE2eRun({ browser, app });
  // Every test that fails from here on carries the app's log tail: the server's half of a failure
  // the browser can only report as "the row never arrived".
  setFailureContext(() => app.log());
  // Installed ONCE, over a page that delegates to whichever browser is current: an `e2eTest` body
  // is bound to its fixtures when the file DEFINES it, so reinstalling on a relaunch would leave
  // every test defined before it driving a closed browser.
  const delegating = {
    url: () => browser.page.url(),
    goto: (url: string, options?: { readonly timeout?: number | undefined }) =>
      browser.page.goto(url, options),
    evaluate: (expression: string) => browser.page.evaluate(expression),
    click: (selector: string) => browser.page.click(selector),
    offline: (enabled: boolean) => browser.page.offline(enabled),
    accessibilityTree: (request: AxTreeRequest) => browser.page.accessibilityTree(request),
  };
  // The members the port declares OPTIONAL are read through getters, off whichever browser is
  // current: one this browser's page lacks stays absent here too, so `setViewport` and `pressKey`
  // refuse by name instead of calling a no-op, and a relaunch switches pages under tests already
  // bound to this one. Defined, not written as getters in the literal: an optional member typed
  // `| undefined` would change the port's public type for every implementer.
  const current: E2eBrowserPage = Object.defineProperties(delegating, {
    press: { enumerable: true, get: () => browser.page.press?.bind(browser.page) },
    viewport: { enumerable: true, get: () => browser.page.viewport?.bind(browser.page) },
    consoleMessages: {
      enumerable: true,
      get: () => browser.page.consoleMessages?.bind(browser.page),
    },
    clearConsole: { enumerable: true, get: () => browser.page.clearConsole?.bind(browser.page) },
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
  deps.beforeEach(
    async () => {
      const alive = !deployed && (await answersWithin(e2eBrowser().page, probeMs));
      if (alive) return;
      deployed = false;
      await browser.close();
      browser = await deps.openBrowser();
      republishE2eBrowser(browser);
    },
    probeMs + LAUNCHED_CLOSE_MS + E2E_BROWSER_OPEN_MS,
  );

  deps.afterAll(async () => {
    setFailureContext(undefined);
    uninstall();
    await browser.close();
    await app.stop();
  }, LAUNCHED_CLOSE_MS + E2E_APP_STOP_MS);
}
