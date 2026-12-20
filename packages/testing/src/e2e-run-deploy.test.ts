// One e2e run over doubles, across FILES: each file's own browser context, opened at its boundary
// and disposed at the next; a deploy's relaunch paid at the boundary that follows it; what the next
// file's `beforeAll` reaches; and a run's end with a relaunch still in flight.
import { afterEach, describe, expect, test } from 'bun:test';
import { CdpCallFailedError, LAUNCHED_CLOSE_MS } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from './cdp-browser';
import { e2eApp, e2eBrowser } from './e2e-browser-handle';
import { E2E_FILE_CONTEXT_MS } from './e2e-file-context';
import { startE2eRun } from './e2e-run';
import {
  clearPublishedRun,
  drainTurns,
  fakeBrowser,
  harness,
  heldOpen,
  pageContext,
  sessionOf,
} from './e2e-run-fixture';
import { E2E_APP_STOP_MS } from './e2e-spawn';

afterEach(clearPublishedRun);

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
      // No per-test reset on a fresh file: what its `beforeAll` set up reaches its first test.
    ]);
    expect(pageContext()).toBe('first-ctx-2');
    expect(sessionOf()).toBe(first.browser.session.requests()[0]);
    const port = run.installedOptions()?.page;
    await port?.goto('/feed');
    // The `page` fixture, installed once, drives the new file's tab.
    expect(first.browserCalls.at(-1)).toBe('goto in first-ctx-2');
  });

  test('tests of one file share its context: between two of them the network and the emulation are reset', async () => {
    const first = fakeBrowser('first');
    const run = await started([first]);
    first.browserCalls.length = 0;
    await run.hooks.before?.();
    await run.hooks.before?.();
    await run.hooks.before?.();
    // The first test of the file keeps its `beforeAll`'s setup; every one after starts clean.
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

// Review #1793, round 1.
describe('unit · what the next file’s setup reaches, and the run’s end', () => {
  test('e2eBrowser().page in the next file’s beforeAll waits for the switch and drives its tab', async () => {
    const first = fakeBrowser('first');
    const run = harness([first]);
    await startE2eRun(run.deps);
    run.hooks.boundary?.();
    await e2eBrowser().page.goto('/setup');
    expect(first.browserCalls.at(-1)).toBe('goto in first-ctx-2');
  });

  test('…and, after a deploy, waits for the relaunch and drives the new browser’s tab', async () => {
    const first = fakeBrowser('first');
    const second = fakeBrowser('second');
    const run = harness([first, second]);
    const gate = heldOpen(run);
    await startE2eRun(run.deps);
    await run.installedOptions()?.newBuild?.();
    run.hooks.boundary?.();
    const going = e2eBrowser().page.goto('/setup');
    await drainTurns();
    expect(first.browserCalls.some((call) => call.startsWith('goto'))).toBe(false);
    gate.resolve();
    await going;
    expect(second.browserCalls.at(-1)).toBe('goto in second-ctx-1');
  });

  test('a relaunch still in flight at the run’s end never starves the app’s stop', async () => {
    const first = fakeBrowser('first');
    const second = fakeBrowser('second');
    const run = harness([first, second]);
    const gate = heldOpen(run);
    await startE2eRun(run.deps);
    await run.installedOptions()?.newBuild?.();
    run.hooks.boundary?.(); // a last file with no tests
    const ending = run.hooks.after?.();
    await drainTurns();
    expect(run.stoppedCount()).toBe(1);
    gate.resolve();
    await ending;
    expect(second.closedCount()).toBe(1);
    // And its deadline holds the relaunch it may wait for, not only a close and a stop.
    expect(run.hooks.afterMs).toBeGreaterThanOrEqual(
      2 * LAUNCHED_CLOSE_MS + E2E_BROWSER_OPEN_MS + E2E_FILE_CONTEXT_MS + E2E_APP_STOP_MS,
    );
  });
});

// Review #1796: two more boundaries while the relaunch was held queued switches on the RETIRING
// browser, and one of them, run after the relaunch, disposed the replacement's context.
describe('unit · boundaries while a relaunch is in flight', () => {
  test('they open nothing on the retiring browser, and the replacement keeps its context', async () => {
    const first = fakeBrowser('first');
    const second = fakeBrowser('second');
    const run = harness([first, second]);
    const gate = heldOpen(run);
    await startE2eRun(run.deps);
    await run.installedOptions()?.newBuild?.();
    first.browserCalls.length = 0;
    run.hooks.boundary?.(); // the deploy's relaunch, held in its open
    run.hooks.boundary?.(); // two files with no tests behind it
    run.hooks.boundary?.();
    await drainTurns();
    gate.resolve();
    await run.hooks.before?.();
    await drainTurns();

    expect(first.browserCalls.filter((call) => !call.startsWith('use'))).toEqual([]);
    expect(second.browserCalls.filter((call) => call.startsWith('Target.dispose'))).toEqual([]);
    expect(pageContext()).toBe('second-ctx-1');
    expect(sessionOf()).toBe('second');
  });
});

// Review #1793, round 2: a switch or relaunch that failed left no file tab, and the following page
// fell back to the browser's FIRST tab — another profile — so a `beforeAll` set up the wrong one.
describe('unit · a failed switch or relaunch is the next call’s refusal, never another tab', () => {
  test('a refused zone seed refuses e2eBrowser().page; the next test relaunches', async () => {
    const first = fakeBrowser('first');
    const second = fakeBrowser('second');
    const run = harness([first, second]);
    let seeds = 0;
    const refused = new CdpCallFailedError({ method: 'Storage.setCookies', detail: 'refused' });
    run.deps.prepareContext = async () => {
      seeds += 1;
      if (seeds === 2) throw refused;
    };
    await startE2eRun(run.deps);
    run.hooks.boundary?.();

    expect(
      await e2eBrowser()
        .page.goto('/setup')
        .catch((error: unknown) => error),
    ).toBe(refused);
    expect(first.browserCalls.some((call) => call.startsWith('goto'))).toBe(false);
    await run.hooks.before?.();
    expect(pageContext()).toBe('second-ctx-1');
  });

  test('a relaunch that could not open a browser refuses the page and the session alike', async () => {
    const first = fakeBrowser('first');
    const run = harness([first]);
    const missing = new CdpCallFailedError({ method: 'launch', detail: 'no chrome' });
    let opens = 0;
    const open = run.deps.openBrowser;
    run.deps.openBrowser = async () => {
      opens += 1;
      if (opens > 1) throw missing;
      return open();
    };
    await startE2eRun(run.deps);
    await run.installedOptions()?.newBuild?.();
    run.hooks.boundary?.();

    expect(
      await e2eBrowser()
        .page.goto('/setup')
        .catch((error: unknown) => error),
    ).toBe(missing);
    expect(
      await e2eBrowser()
        .session.setCookie('http://localhost:4000', 'n', 'v')
        .catch((error: unknown) => error),
    ).toBe(missing);
    expect(first.browserCalls.some((call) => call.startsWith('goto'))).toBe(false);
  });
});
