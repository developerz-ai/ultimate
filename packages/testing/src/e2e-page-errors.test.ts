// An e2e test green on a page that threw: the console was recorded and nothing read it, so an
// island whose `mount` always throws passed every test that opened its page.

import { expect, test } from 'bun:test';
import type { E2eConsoleMessage } from './e2e-console';
import { e2eRunner } from './e2e-driver';
import type { E2eBrowserPage } from './e2e-page';
import { consoleMessages } from './e2e-page-input';
import type { E2eBody } from './test-types';

/** A tab that prints `lines` when it is opened, as an island that mounts there does. */
function tab(lines: readonly E2eConsoleMessage[], url = 'http://127.0.0.1:3000/posts') {
  let shown: E2eConsoleMessage[] = [];
  const port: E2eBrowserPage = {
    url: () => url,
    goto: async () => {
      shown.push(...lines);
    },
    // What the audit asks of a page: it has settled, and nothing on it lacks a name.
    evaluate: async (expression) =>
      JSON.stringify({
        ...(expression.includes('timeOrigin') ? { ready: true, id: '1', url } : {}),
        probe: { lang: 'en', title: 'Posts', images: [], hidden: [] },
      }),
    accessibilityTree: async () => [],
    click: async () => undefined,
    consoleMessages: () => [...shown],
    clearConsole: () => {
      shown = [];
    },
  };
  const { run } = e2eRunner({ page: port, baseUrl: 'http://127.0.0.1:3000' });
  return (body: E2eBody) =>
    run(body).then(
      () => 'passed',
      (error: unknown) => String(error),
    );
}

const THROWN = {
  level: 'error',
  text: 'TypeError: x is null\n  at mount',
  source: 'exception',
} as const;
const LOGGED = { level: 'error', text: 'a console.error', source: 'console' } as const;
const open: E2eBody = async ({ page }) => {
  await page.goto('/posts');
};

test('a page that threw fails the test, quoting each error', async () => {
  const said = await tab([THROWN, LOGGED])(open);
  expect(said).toContain('X_E2E_CONSOLE_ERRORS');
  expect(said).toContain('TypeError: x is null');
  expect(said).not.toContain('a console.error');
});

test('a console.error alone is the app’s own to judge', async () => {
  expect(await tab([LOGGED])(open)).toBe('passed');
});

test('a test that read the console has judged it, and the next one has not', async () => {
  const run = tab([THROWN]);
  const reads: E2eBody = async ({ page }) => {
    await page.goto('/posts');
    expect((await consoleMessages(page)).map((one) => one.source)).toEqual(['exception']);
  };
  expect(await run(reads)).toBe('passed');
  expect(await run(open)).toContain('X_E2E_CONSOLE_ERRORS');
});

test('a test that failed says its own failure', async () => {
  const fails: E2eBody = async ({ page }) => {
    await page.goto('/posts');
    expect(1).toBe(2);
  };
  expect(await tab([THROWN])(fails)).not.toContain('X_E2E_CONSOLE_ERRORS');
});
