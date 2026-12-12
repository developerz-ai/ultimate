// The service-worker handover, against a recorder for the adapter's half and a fake `navigator`
// for the in-page half. The case this file exists for (#678): the FIRST page of a run is already
// committed when its worker installs, so `clients.claim()` can miss it — `ready` resolves, no
// `controllerchange` ever fires, and the whole budget went to waiting for nothing.

import { describe, expect, test } from 'bun:test';
import { realPerformanceNow, withFrozenClock } from './determinism';
import { runInFakePage } from './e2e-dom-fixture';
import type { E2eBrowserPage } from './e2e-page';
import { e2ePage } from './e2e-page';
import { CLAIM_GRACE_MS, serviceWorkerExpression } from './e2e-service-worker';

const BASE = 'http://127.0.0.1:3000';

interface Recorder extends E2eBrowserPage {
  readonly visited: string[];
  readonly evaluated: string[];
}

const recorder = (states: readonly string[], at = 'https://app.test/banks'): Recorder => {
  const visited: string[] = [];
  const evaluated: string[] = [];
  let turn = 0;
  return {
    visited,
    evaluated,
    url: () => at,
    goto: (url: string) => {
      visited.push(url);
      return Promise.resolve(undefined);
    },
    evaluate: (expression: string) => {
      evaluated.push(expression);
      const state = states[Math.min(turn, states.length - 1)];
      turn += 1;
      return Promise.resolve(JSON.stringify({ state }));
    },
    click: () => Promise.resolve(),
  };
};

describe('unit · waitForServiceWorker hands the first page over', () => {
  test('an unclaimed page is reloaded once, and the reload is what the worker answers', async () => {
    const browser = recorder(['unclaimed', 'controlled']);
    await e2ePage({ page: browser, baseUrl: BASE }).waitForServiceWorker();
    expect(browser.visited).toEqual(['https://app.test/banks']);
    expect(browser.evaluated).toHaveLength(2);
  });

  test('the reload receives the remaining budget when performance.now is pinned', async () => {
    await withFrozenClock('2026-01-01T00:00:00.000Z', async () => {
      const browser = recorder(['unclaimed', 'controlled']);
      const originalPerformanceNow = performance.now;
      performance.now = () => 1234.5;
      try {
        const page: E2eBrowserPage = {
          ...browser,
          goto: async (url, options) => {
            // real-clock: the handover must account for time spent in navigation.
            await Bun.sleep(100);
            return browser.goto(url, options);
          },
        };
        await e2ePage({ page, baseUrl: BASE }).waitForServiceWorker({ timeoutMs: 10_000 });
        expect(browser.visited).toHaveLength(1);
        expect(browser.evaluated).toHaveLength(2);
        const budget = browser.evaluated[1]?.match(
          /setTimeout\(\(\) => resolve\('absent'\), (\d+)\)/,
        );
        expect(budget).not.toBeNull();
        expect(Number(budget?.[1])).toBeLessThanOrEqual(9_950);
        expect(Number(budget?.[1])).toBeGreaterThanOrEqual(CLAIM_GRACE_MS);
      } finally {
        performance.now = originalPerformanceNow;
      }
    });
  });

  // A navigation to the same URL with a `#fragment` is a SAME-DOCUMENT navigation: the uncontrolled
  // document is never replaced, so the handover would reload nothing. The fragment is dropped.
  test('the reload drops a fragment, so it is a real navigation and not a scroll', async () => {
    const browser = recorder(['unclaimed', 'controlled'], 'https://app.test/banks?tab=2#row-7');
    await e2ePage({ page: browser, baseUrl: BASE }).waitForServiceWorker();
    expect(browser.visited).toEqual(['https://app.test/banks?tab=2']);
  });

  test('a page already controlled is not reloaded', async () => {
    const browser = recorder(['controlled']);
    await e2ePage({ page: browser, baseUrl: BASE }).waitForServiceWorker();
    expect(browser.visited).toEqual([]);
  });

  test('a page still uncontrolled after the reload is refused, saying it was reloaded', async () => {
    const browser = recorder(['unclaimed', 'unclaimed']);
    const error = await e2ePage({ page: browser, baseUrl: BASE })
      .waitForServiceWorker()
      .catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_E2E_SERVICE_WORKER_ABSENT');
    expect((error as { cause: string }).cause).toContain('reloaded once');
    expect(browser.visited).toHaveLength(1);
  });

  // No registration at all is not a handover problem: a reload would answer the same, and the
  // fix is the build — so nothing is navigated and the refusal says where the worker comes from.
  test('no worker at all is refused without a reload', async () => {
    const browser = recorder(['absent']);
    const error = await e2ePage({ page: browser, baseUrl: BASE })
      .waitForServiceWorker()
      .catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_E2E_SERVICE_WORKER_ABSENT');
    expect(browser.visited).toEqual([]);
  });

  test('a test raises the budget for the one call that needs it', async () => {
    const browser = recorder(['absent']);
    const error = await e2ePage({ page: browser, baseUrl: BASE })
      .waitForServiceWorker({ timeoutMs: 45_000 })
      .catch((e: unknown) => e);
    expect(browser.evaluated[0]).toContain('45000');
    expect((error as { cause: string }).cause).toContain('45000ms');
  });

  test('a per-call budget that is not a number is refused before the page sees it', async () => {
    const browser = recorder(['controlled']);
    await expect(
      e2ePage({ page: browser, baseUrl: BASE }).waitForServiceWorker({ timeoutMs: Number.NaN }),
    ).rejects.toThrow(/timeoutMs/);
    expect(browser.evaluated).toEqual([]);
  });
});

/**
 * A `navigator.serviceWorker` whose worker is active and which may or may not claim the page. One
 * that `claims` does so a macrotask after the page starts listening — inside the grace, by event.
 */
const container = (input: { controller: boolean; claims?: boolean }) => {
  const listeners: (() => void)[] = [];
  const sw: { controller: object | null; ready: Promise<object>; addEventListener: unknown } = {
    controller: input.controller ? {} : null,
    ready: Promise.resolve({}),
    addEventListener: (_type: string, fn: () => void) => {
      listeners.push(fn);
      if (input.claims === true && listeners.length === 1) {
        setTimeout(() => {
          sw.controller = {};
          for (const listener of listeners) listener();
        }, 0);
      }
    },
  };
  return { serviceWorker: sw };
};

describe('unit · the in-page half', () => {
  const run = async (navigator: unknown, timeoutMs = 2_000): Promise<unknown> =>
    JSON.parse(String(await runInFakePage(serviceWorkerExpression(timeoutMs), { navigator })));

  test('a controlled page answers controlled', async () => {
    expect(await run(container({ controller: true }))).toEqual({ state: 'controlled' });
  });

  test('a claim inside the grace answers controlled', async () => {
    expect(await run(container({ controller: false, claims: true }))).toEqual({
      state: 'controlled',
    });
  });

  // The frozen harness clock must not turn a real-time grace into an instantaneous assertion.
  test('an active worker that never claims the page answers unclaimed, after the grace', async () => {
    await withFrozenClock('2026-01-01T00:00:00.000Z', async () => {
      const frozen = Date.now();
      // Pin this clock locally: the harness leaves performance.now live for the many elapsed-time
      // readers that need it, so this test freezes it for its own body and puts it back in finally.
      const originalPerformanceNow = performance.now;
      const frozenPerformanceNow = 1234.5;
      performance.now = () => frozenPerformanceNow;
      try {
        const began = realPerformanceNow();
        expect(await run(container({ controller: false }))).toEqual({ state: 'unclaimed' });
        expect(realPerformanceNow() - began).toBeGreaterThanOrEqual(CLAIM_GRACE_MS - 50);
        // The wait advances real time without moving either of the deterministic clocks.
        expect(performance.now()).toBe(frozenPerformanceNow);
        expect(Date.now()).toBe(frozen);
      } finally {
        performance.now = originalPerformanceNow;
      }
    });
  });

  test('no registration ever ready answers absent at the deadline', async () => {
    const navigator = {
      serviceWorker: { controller: null, ready: new Promise(() => {}), addEventListener() {} },
    };
    expect(await run(navigator, 50)).toEqual({ state: 'absent' });
  });

  test('a browser with no serviceWorker answers absent rather than throwing', async () => {
    expect(await run({})).toEqual({ state: 'absent' });
  });
});
