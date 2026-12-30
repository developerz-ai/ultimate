// A run somebody stopped ends the call it is in: a page that never loads and a file that never comes
// held the worker, and the browser it rents, for the rest of their own timeout. A call made AFTER the
// stop still goes through: that is a run signing out of the site in its `finally`.

import { describe, expect, test } from 'bun:test';
import { noWaitClock, UltimateError } from '@ultimat3/core';
import { fakeCdpBrowser } from './cdp-fake-fixture';
import { cdpTarget } from './cdp-target';
import { pageOverTarget } from './page-over-target';

const URL_A = 'https://shop.test/orders';
const stopped = new UltimateError({
  code: 'X_ABORTED',
  cause: 'somebody stopped the run',
  fix: 'x jobs show <id>   # the run itself',
});

const open = async (goto?: () => Promise<unknown>) => {
  const stop = new AbortController();
  const clock = noWaitClock;
  const browser = fakeCdpBrowser({ url: URL_A, html: '<p>orders</p>' });
  const page = await browser.newPage();
  const target = await cdpTarget({
    browser,
    page: goto === undefined ? page : Object.assign(page, { goto }),
    rules: { allowHosts: ['shop.test'] },
    clock,
  });
  const over = pageOverTarget(target, {
    clock,
    allowHosts: ['shop.test'],
    defaultTimeoutMs: 600_000,
    signal: stop.signal,
  });
  return { page: over, stop };
};

const outcome = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'answered',
    (error: unknown) => error,
  );

describe('unit · a stopped run ends the call it is in', () => {
  test('a navigation still loading', async () => {
    const loading = Promise.withResolvers<unknown>();
    const { page, stop } = await open(() => loading.promise);
    const call = outcome(page.goto(URL_A));
    await new Promise((next) => setImmediate(next));
    stop.abort(stopped);
    expect(await call).toBe(stopped);
    // The browser closes under the abandoned call: its rejection is nobody's, and never unhandled.
    loading.reject(new Error('Target closed'));
    await new Promise((next) => setImmediate(next));
  });

  test('a download still on its way', async () => {
    const { page, stop } = await open();
    const call = outcome(page.download({ timeout: 600_000 }));
    stop.abort(stopped);
    expect(await call).toBe(stopped);
  });

  test('a navigation made after the stop goes through: the run is signing out', async () => {
    const visited: string[] = [];
    const { page, stop } = await open(async () => {
      visited.push('sign-out');
      return null;
    });
    stop.abort(stopped);
    expect(await outcome(page.goto('https://shop.test/logout'))).toBe('answered');
    expect(visited).toEqual(['sign-out']);
  });
});
