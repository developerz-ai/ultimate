// One e2e run over doubles: the app and the browser are fakes, Bun's hooks are captured, and what
// is asserted is the run's own contract — the page it installs follows the CURRENT browser, a
// deploy or a hung browser is relaunched before the next test, and everything is released after.
import { afterEach, describe, expect, test } from 'bun:test';
import { LAUNCHED_CLOSE_MS } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import { E2E_BROWSER_OPEN_MS } from './cdp-browser';
import { registerSessionPort } from './cdp-ports';
import type { E2eApp } from './e2e-app';
import { e2eApp, e2eBaseUrl, e2eBrowser } from './e2e-browser-handle';
import type { E2eDriverOptions } from './e2e-driver';
import { e2ePage } from './e2e-page';
import { consoleMessages, markConsoleStart, pressKey, setViewport } from './e2e-page-input';
import { startE2eRun } from './e2e-run';
import { E2E_APP_STOP_MS } from './e2e-spawn';
import { withFailureContext } from './failure-context';

afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for('ultimate.e2e.run'));
});

/**
 * A browser whose pages record every call and answer `evaluate` with `answer`. Its session records
 * what the run asks of the browser: each context created and disposed, the tab opened in it, the
 * session's default pointed at it, the cookies set in it, and the network switch.
 */
function fakeBrowser(
  name: string,
  answer: () => Promise<unknown> = async () => 1,
  extra: Record<string, unknown> = {},
) {
  const calls: string[] = [];
  const browserCalls: string[] = [];
  let closed = 0;
  let contexts = 0;
  const pageIn = (where: string) => ({
    where,
    url: () => `${name}:url`,
    goto: async (url: string) => {
      calls.push(`goto ${url}`);
      browserCalls.push(`goto in ${where}`);
    },
    evaluate: (expression: string) => {
      calls.push(`evaluate ${expression}`);
      return answer();
    },
    click: async (selector: string) => {
      calls.push(`click ${selector}`);
    },
    offline: async (enabled: boolean) => {
      calls.push(`offline ${String(enabled)}`);
    },
    restoreEmulation: async () => {
      browserCalls.push(`restoreEmulation ${where}`);
    },
    ...extra,
  });
  const page = pageIn('default');
  let using: Promise<string | undefined> = Promise.resolve(undefined);
  const session = {
    offline: async (enabled: boolean) => {
      browserCalls.push(`session.offline ${String(enabled)}`);
    },
    setCookie: async (_url: string, cookie: string) => {
      browserCalls.push(`session.setCookie ${String(await using)} ${cookie}`);
    },
    // Which browser answered: the published session forwards to the current one.
    requests: () => [name],
  };
  registerSessionPort(session as never, {
    connection: {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'Target.createBrowserContext') {
          contexts += 1;
          browserCalls.push(`create ${name}-ctx-${String(contexts)}`);
          return { result: { browserContextId: `${name}-ctx-${String(contexts)}` } };
        }
        browserCalls.push(`${method} ${String(params['browserContextId'])}`);
        return { result: {} };
      },
    } as never,
    openTab: async (id: string) => {
      browserCalls.push(`tab ${id}`);
      return pageIn(id) as never;
    },
    deliverPush: async () => undefined,
    useContext: (next) => {
      using = Promise.resolve(next);
      using.catch(() => undefined);
      browserCalls.push(typeof next === 'object' ? 'use pending' : `use ${String(next)}`);
    },
    context: () => using,
    setCookieIn: async (id, url, cookie, value) => {
      browserCalls.push(`cookie ${String(id)} ${url} ${cookie}=${value}`);
    },
  });
  const browser = {
    page,
    session,
    // Counted only once the reap has FINISHED: a run that starts a close and moves on leaves a
    // Chrome beside the next launch, and reads here as never closed.
    close: async () => {
      // A macrotask first: a run that started the close without awaiting it reads zero here.
      await new Promise((reap) => setTimeout(reap, 0));
      closed += 1;
    },
  } as unknown as E2eBrowser;
  return { browser, calls, browserCalls, closedCount: () => closed };
}

/** The browser the published session drives now: it forwards, so it is never one of them itself. */
const sessionOf = (): string | undefined => e2eBrowser().session.requests()[0];

/** The context the published page lives in: `default` for the browser's first tab. */
const pageContext = (): string => (e2eBrowser().page as unknown as { where: string }).where;

function harness(browsers: ReturnType<typeof fakeBrowser>[]) {
  const restarts: (Readonly<Record<string, string>> | undefined)[] = [];
  let stopped = 0;
  const app: E2eApp = {
    base: 'http://localhost:4000',
    stateDir: '/tmp/state',
    log: () => 'GET /feed 500 X_LIVE_QUERY_UNKNOWN',
    stop: async () => {
      stopped += 1;
    },
    restart: async (env) => {
      restarts.push(env);
    },
  };
  const queue = [...browsers];
  let installed: E2eDriverOptions | undefined;
  let uninstalled = 0;
  const hooks: {
    boundary?: () => void;
    before?: () => Promise<void>;
    after?: () => Promise<void>;
    beforeMs?: number | undefined;
    afterMs?: number | undefined;
  } = {};
  return {
    app,
    restarts,
    stoppedCount: () => stopped,
    installedOptions: () => installed,
    uninstalledCount: () => uninstalled,
    hooks,
    deps: {
      app,
      openBrowser: async () => {
        const next = queue.shift();
        if (next === undefined)
          expect.unreachable('the run opened more browsers than the test gave it');
        return next.browser;
      },
      install: (options: E2eDriverOptions) => {
        installed = options;
        return () => {
          uninstalled += 1;
        };
      },
      beforeEach: (hook: () => Promise<void>, timeoutMs?: number) => {
        hooks.before = hook;
        hooks.beforeMs = timeoutMs;
      },
      afterAll: (hook: () => Promise<void>, timeoutMs?: number) => {
        hooks.after = hook;
        hooks.afterMs = timeoutMs;
      },
      onFileBoundary: (hook: () => void) => {
        hooks.boundary = hook;
      },
      prepareContext: (session: {
        setCookie(url: string, name: string, value: string): Promise<void>;
      }) => session.setCookie('http://localhost:4000', 'zone', 'America/Los_Angeles'),
      probeMs: 20,
    },
  };
}

describe('unit · one e2e run', () => {
  // Bun's 5 s hook default killed both mid-work: a relaunch's open in flight, later assigned over
  // the next relaunch's browser and never closed; a close cut short as the run exited — each a
  // Chrome profile left in the temp root.
  test('its hooks are given the designed length of what they do, never Bun’s 5 s default', async () => {
    const run = harness([fakeBrowser('first')]);
    await startE2eRun(run.deps);

    expect(run.hooks.beforeMs).toBeGreaterThanOrEqual(20 + LAUNCHED_CLOSE_MS + E2E_BROWSER_OPEN_MS);
    expect(run.hooks.afterMs).toBeGreaterThanOrEqual(LAUNCHED_CLOSE_MS + E2E_APP_STOP_MS);
  });

  test('publishes the app and the browser, and installs a page over the app’s origin', async () => {
    const first = fakeBrowser('first');
    const run = harness([first]);
    await startE2eRun(run.deps);
    expect(e2eBaseUrl()).toBe('http://localhost:4000');
    expect(e2eApp().base).toBe(run.app.base);
    expect(sessionOf()).toBe(first.browser.session.requests()[0]);
    expect(run.installedOptions()?.baseUrl).toBe('http://localhost:4000');
  });

  test('the installed page drives whichever browser is current, all five members', async () => {
    const first = fakeBrowser('first');
    const run = harness([first]);
    await startE2eRun(run.deps);
    const page = run.installedOptions()?.page;
    if (page === undefined) expect.unreachable('nothing was installed');
    await page.goto('/a');
    await page.evaluate('2');
    await page.click('#b');
    await page.offline?.(true);
    expect(page.url()).toBe('first:url');
    expect(first.calls).toEqual(['goto /a', 'evaluate 2', 'click #b', 'offline true']);
  });

  test('the optional members reach `setViewport`, `pressKey` and the console through the fixture, from the current browser', async () => {
    const withTab = (name: string) => {
      const log: string[] = [];
      return {
        log,
        browser: fakeBrowser(name, async () => 1, {
          viewport: async (size: { width: number; zoom?: number }) => {
            log.push(`viewport ${String(size.width)} ${String(size.zoom)}`);
          },
          press: async (key: string) => {
            log.push(`press ${key}`);
          },
          consoleMessages: () => [{ level: 'error', text: `${name} broke` }],
          clearConsole: () => undefined,
        }),
      };
    };
    const first = withTab('first');
    const second = withTab('second');
    const run = harness([first.browser, second.browser]);
    await startE2eRun(run.deps);
    const port = run.installedOptions()?.page;
    if (port === undefined) expect.unreachable('nothing was installed');
    // What the run hands a test as `{ page }`.
    const page = e2ePage({ page: port, baseUrl: 'http://localhost:4000' });
    await setViewport(page, { width: 1280, height: 800, zoom: 2 });
    await pressKey(page, '?');
    expect(first.log).toEqual(['viewport 1280 2', 'press ?']);
    expect((await consoleMessages(page)).map((m) => m.text)).toEqual(['first broke']);
    // A deploy, then the relaunch before the next test: the same fixture drives the second browser.
    await run.installedOptions()?.newBuild?.();
    await run.hooks.before?.();
    await pressKey(page, 'Tab');
    expect(second.log).toEqual(['press Tab']);
  });

  test('markConsoleStart reaches the current browser: only what was printed after it is read', async () => {
    const lines: { level: string; text: string }[] = [{ level: 'error', text: 'stale' }];
    const run = harness([
      fakeBrowser('first', async () => 1, {
        consoleMessages: () => [...lines],
        clearConsole: () => {
          lines.length = 0;
        },
      }),
    ]);
    await startE2eRun(run.deps);
    const port = run.installedOptions()?.page;
    if (port === undefined) expect.unreachable('nothing was installed');
    const page = e2ePage({ page: port, baseUrl: 'http://localhost:4000' });
    expect((await consoleMessages(page)).map((m) => m.text)).toEqual(['stale']);
    await markConsoleStart(page);
    lines.push({ level: 'error', text: 'fresh' });
    expect((await consoleMessages(page)).map((m) => m.text)).toEqual(['fresh']);
  });

  test('a member the current browser lacks stays absent, so the fixture refuses by name', async () => {
    const run = harness([fakeBrowser('bare')]);
    await startE2eRun(run.deps);
    const port = run.installedOptions()?.page;
    if (port === undefined) expect.unreachable('nothing was installed');
    const page = e2ePage({ page: port, baseUrl: 'http://localhost:4000' });
    const refused = await pressKey(page, 'Tab').catch((error: unknown) => error);
    expect((refused as { code?: string }).code).toBe('X_TEST_FIXTURE_UNAVAILABLE');
  });

  test('a deploy restarts the app with a new build id, and the next test gets a new browser', async () => {
    const first = fakeBrowser('first');
    const second = fakeBrowser('second');
    const run = harness([first, second]);
    await startE2eRun(run.deps);
    await run.installedOptions()?.newBuild?.();
    expect(run.restarts[0]?.['BUILD_ID']).toStartWith('e2e-build-1-');
    await run.hooks.before?.();
    expect(first.closedCount()).toBe(1);
    expect(sessionOf()).toBe(second.browser.session.requests()[0]);
    expect(run.installedOptions()?.page.url()).toBe('second:url');
  });

  test('a browser that answers keeps its place; one that hangs is relaunched', async () => {
    const alive = fakeBrowser('alive');
    const run = harness([alive]);
    await startE2eRun(run.deps);
    await run.hooks.before?.();
    expect(alive.closedCount()).toBe(0);

    const hung = fakeBrowser('hung', () => new Promise(() => undefined));
    const fresh = fakeBrowser('fresh');
    const second = harness([hung, fresh]);
    await startE2eRun(second.deps);
    await second.hooks.before?.();
    expect(hung.closedCount()).toBe(1);
    expect(sessionOf()).toBe(fresh.browser.session.requests()[0]);
  });

  test('while the run lasts, a failing test carries the app’s log tail; after it, none', async () => {
    const run = harness([fakeBrowser('only')]);
    await startE2eRun(run.deps);
    const during = withFailureContext(new TypeError('the row never arrived')) as Error;
    expect(during.message).toContain('GET /feed 500 X_LIVE_QUERY_UNKNOWN');
    await run.hooks.after?.();
    const after = withFailureContext(new TypeError('later')) as Error;
    expect(after.message).toBe('later');
  });

  test('after the last test it uninstalls, closes the browser and stops the app', async () => {
    const only = fakeBrowser('only');
    const run = harness([only]);
    await startE2eRun(run.deps);
    await run.hooks.after?.();
    expect([run.uninstalledCount(), only.closedCount(), run.stoppedCount()]).toEqual([1, 1, 1]);
  });

  test('a browser that will not open stops the app it was opened for', async () => {
    const run = harness([]);
    const error = await startE2eRun({
      ...run.deps,
      openBrowser: () => Promise.reject(new TypeError('no chrome')),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(run.stoppedCount()).toBe(1);
  });
});

// Since 32.1.0 files run in path order, and every file shared ONE browser context: a sign-in, an
// offline switch or a service worker one file left reached the next. Each file now gets its own.
describe('unit · one browser context per e2e file', () => {
  const started = async (browsers: ReturnType<typeof fakeBrowser>[]) => {
    const run = harness(browsers);
    await startE2eRun(run.deps);
    return run;
  };

  test('the first file already runs in a context of its own, seeded with the zone', async () => {
    const first = fakeBrowser('first');
    await started([first]);
    expect(first.browserCalls).toEqual([
      'use pending',
      'session.offline false',
      'create first-ctx-1',
      'tab first-ctx-1',
      'cookie first-ctx-1 http://localhost:4000 zone=America/Los_Angeles',
    ]);
    expect(pageContext()).toBe('first-ctx-1');
  });

  test('at a file boundary the next test drives a tab in a NEW context, and the last is disposed', async () => {
    const first = fakeBrowser('first');
    const run = await started([first]);
    await run.hooks.before?.();
    first.browserCalls.length = 0;

    run.hooks.boundary?.();
    // Synchronous: the file's own `beforeAll`, which runs before any `beforeEach`, already waits.
    expect(first.browserCalls).toEqual(['use pending']);
    await run.hooks.before?.();

    expect(first.browserCalls).toEqual([
      'use pending',
      'Target.disposeBrowserContext first-ctx-1',
      'session.offline false',
      'create first-ctx-2',
      'tab first-ctx-2',
      'cookie first-ctx-2 http://localhost:4000 zone=America/Los_Angeles',
      // The per-test reset, free on a fresh context (`cdp-e2e-session.test.ts`).
      'session.offline false',
      'restoreEmulation first-ctx-2',
    ]);
    expect(pageContext()).toBe('first-ctx-2');
    expect(sessionOf()).toBe(first.browser.session.requests()[0]);
    const port = run.installedOptions()?.page;
    await port?.goto('/feed');
    // The `page` fixture, installed once, drives the new file's tab.
    expect(first.browserCalls.at(-1)).toBe('goto in first-ctx-2');
  });

  test('tests of one file share its context: only the network and the emulation are reset', async () => {
    const first = fakeBrowser('first');
    const run = await started([first]);
    first.browserCalls.length = 0;
    await run.hooks.before?.();
    await run.hooks.before?.();
    expect(first.browserCalls).toEqual([
      'session.offline false',
      'restoreEmulation first-ctx-1',
      'session.offline false',
      'restoreEmulation first-ctx-1',
    ]);
  });

  test('a relaunched browser gets the file’s context too', async () => {
    const first = fakeBrowser('first');
    const second = fakeBrowser('second');
    const run = await started([first, second]);
    await run.installedOptions()?.newBuild?.();
    await run.hooks.before?.();
    expect(second.browserCalls).toContain('create second-ctx-1');
    expect(pageContext()).toBe('second-ctx-1');
    expect(sessionOf()).toBe(second.browser.session.requests()[0]);
  });

  test('a boundary right after a deploy opens nothing on the browser about to be closed', async () => {
    const first = fakeBrowser('first');
    const second = fakeBrowser('second');
    const run = await started([first, second]);
    await run.installedOptions()?.newBuild?.();
    first.browserCalls.length = 0;
    run.hooks.boundary?.();
    await run.hooks.before?.();
    expect(first.browserCalls).toEqual([]);
    expect(pageContext()).toBe('second-ctx-1');
  });

  test('a switch the browser refused relaunches it, rather than failing every later test', async () => {
    const first = fakeBrowser('first');
    const second = fakeBrowser('second');
    const run = await started([first, second]);
    const port = first.browser.session as { offline: (e: boolean) => Promise<void> };
    port.offline = () => Promise.reject(new TypeError('the browser closed the CDP connection'));
    run.hooks.boundary?.();
    await run.hooks.before?.();
    expect(first.closedCount()).toBe(1);
    expect(pageContext()).toBe('second-ctx-1');
  });

  test('a boundary after the last file is ignored: the run is closing its browser', async () => {
    const first = fakeBrowser('first');
    const run = await started([first]);
    await run.hooks.after?.();
    first.browserCalls.length = 0;
    run.hooks.boundary?.();
    await Promise.resolve();
    expect(first.browserCalls).toEqual([]);
  });

  // 1b: `e2eApp().restart({ BUILD_ID })` is documented as a deploy, and was the raw app's: the
  // browser that rendered the old build stayed for the next test.
  test('e2eApp().restart() is a deploy: the next test gets a new browser', async () => {
    const first = fakeBrowser('first');
    const second = fakeBrowser('second');
    const run = await started([first, second]);
    await e2eApp().restart({ BUILD_ID: 'b2' });
    expect(run.restarts).toEqual([{ BUILD_ID: 'b2' }]);
    await run.hooks.before?.();
    expect(first.closedCount()).toBe(1);
    expect(sessionOf()).toBe(second.browser.session.requests()[0]);
  });
});

// A deploy in file A's last test, then file B's `beforeAll`: it read `e2eBrowser().session` before
// any `beforeEach` relaunched, and signed in on the browser about to be closed — then lost it.
describe('unit · the relaunch a deploy owes is paid at the next file boundary', () => {
  test('the next file’s beforeAll lands on the relaunched browser, in that file’s context', async () => {
    const first = fakeBrowser('first');
    const second = fakeBrowser('second');
    const run = harness([first, second]);
    await startE2eRun(run.deps);
    const captured = e2eBrowser().session; // as an app fixture captures it, once
    await run.installedOptions()?.newBuild?.();

    run.hooks.boundary?.();
    await e2eBrowser().session.setCookie('http://localhost:4000', 'signed-in', 'ada');
    await captured.setCookie('http://localhost:4000', 'captured', 'ada');

    expect(first.closedCount()).toBe(1);
    expect(second.browserCalls).toContain('session.setCookie second-ctx-1 signed-in');
    expect(second.browserCalls).toContain('session.setCookie second-ctx-1 captured');
    expect(first.browserCalls.some((call) => call.startsWith('session.setCookie'))).toBe(false);
    // Paid once: the first test of the file finds a live browser and keeps it.
    await run.hooks.before?.();
    expect(sessionOf()).toBe('second');
  });
});
