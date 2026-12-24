// An e2e test green on a page that threw: the console was recorded and nothing read it, so an
// island whose `mount` always throws passed every test that opened its page.

import { afterEach, expect, spyOn, test } from 'bun:test';
import type { E2eConsoleMessage } from './e2e-console';
import { e2eRunner } from './e2e-driver';
import type { E2eBrowserPage } from './e2e-page';
import { consoleMessages } from './e2e-page-input';
import type { E2eBody } from './test-types';
import { testWarningsIn } from './test-warning';

const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
const printed = (): readonly string[] =>
  testWarningsIn(stderr.mock.calls.map(([line]) => String(line)).join(''));
afterEach(() => {
  stderr.mockClear();
});
/**
 * A warning is said once per process, and `--rerun-each` loads this file again in the same one: a
 * name no earlier run used.
 */
const RUN = String(Bun.nanoseconds());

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
  return (body: E2eBody, name: string) =>
    run(body, undefined, name).then(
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

test('a page that threw is named, with the test that passed on it', async () => {
  const run = tab([THROWN, THROWN, LOGGED]);
  const name = `opens the posts page, run ${RUN}`;
  expect(await run(open, name)).toBe('passed');
  expect(printed()).toEqual([
    `e2e test "${name}" passed while its page, http://127.0.0.1:3000/posts, threw 2 uncaught error(s): "TypeError: x is null\\n  at mount" — fix: await expectNoConsoleErrors(page)   # at the end of the test, once the error is fixed; from the next major an uncaught error fails the test`,
  ]);
});

test('no throw, no word: a console.error is the app’s own to judge', async () => {
  expect(await tab([LOGGED])(open, 'logs only')).toBe('passed');
  expect(printed()).toEqual([]);
});

test('a test that read the console has judged it', async () => {
  const run = tab([THROWN]);
  const reads: E2eBody = async ({ page }) => {
    await page.goto('/posts');
    expect((await consoleMessages(page)).map((one) => one.source)).toEqual(['exception']);
  };
  expect(await run(reads, 'shows the error page')).toBe('passed');
  expect(printed()).toEqual([]);
  // The next test on the same tab has not.
  expect(await run(open, `opens it again, run ${RUN}`)).toBe('passed');
  expect(printed()).toHaveLength(1);
});

test('a test that failed says only its own failure', async () => {
  const fails: E2eBody = async ({ page }) => {
    await page.goto('/posts');
    expect(1).toBe(2);
  };
  expect(await tab([THROWN])(fails, 'fails')).not.toBe('passed');
  expect(printed()).toEqual([]);
});
