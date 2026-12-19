// One e2e run over doubles: the app and the browser are fakes, Bun's hooks are captured, and what
// is asserted is the run's own contract — the page it installs follows the CURRENT browser, a
// deploy or a hung browser is relaunched before the next test, and everything is released after.
// Per-file contexts and deploys at a file boundary: `e2e-run-deploy.test.ts`.
import { afterEach, describe, expect, test } from 'bun:test';
import { LAUNCHED_CLOSE_MS } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from './cdp-browser';
import { e2eApp, e2eBaseUrl } from './e2e-browser-handle';
import { e2ePage } from './e2e-page';
import { consoleMessages, markConsoleStart, pressKey, setViewport } from './e2e-page-input';
import { startE2eRun } from './e2e-run';
import { clearPublishedRun, fakeBrowser, harness, sessionOf } from './e2e-run-fixture';
import { E2E_APP_STOP_MS } from './e2e-spawn';
import { withFailureContext } from './failure-context';

afterEach(clearPublishedRun);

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
