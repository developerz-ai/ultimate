// A run stopped while its browser is still being opened: a page that never comes, or a provider that
// never answers, held the worker for the library's own three minutes and then ran the whole body.

import { describe, expect, test } from 'bun:test';
import { noWaitClock, structuredLogger, UltimateError } from '@ultimat3/core';
import { fakeCdpLauncher } from './cdp-fake-fixture';
import type { CdpBrowserLike, CdpLauncherLike } from './cdp-port';
import type { SessionInit } from './driver';
import { localBrowser, remoteBrowser } from './driver-cdp';

const stopped = new UltimateError({
  code: 'X_ABORTED',
  cause: 'somebody stopped the run',
  fix: 'x jobs show <id>   # the run itself',
});

const init = (signal: AbortSignal): SessionInit => ({
  name: 'orders',
  logger: structuredLogger({ writer: () => undefined }),
  rules: { allowHosts: ['shop.test'] },
  clock: noWaitClock,
  timeoutMs: 1_000,
  signal,
});

const turns = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((next) => setImmediate(next));
};

const outcome = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'opened',
    (error: unknown) => error,
  );

describe('unit · a run stopped while its browser opens', () => {
  test('a tab that never comes: refused with the stop, and the browser closed', async () => {
    const { browser } = fakeCdpLauncher({ url: 'https://shop.test/', html: '<p>hi</p>' });
    let closes = 0;
    const silent: CdpBrowserLike = {
      ...browser,
      newPage: () => new Promise(() => undefined),
      close: () => {
        closes += 1;
        return Promise.resolve();
      },
    };
    const launcher: CdpLauncherLike = { launch: () => Promise.resolve(silent) };
    const stop = new AbortController();
    const opening = outcome(localBrowser({ launcher }).open(init(stop.signal)));
    await turns();
    stop.abort(stopped);
    expect(await opening).toBe(stopped);
    expect(closes).toBe(1);
  });

  test('a provider that never answers: refused with the stop, and the rental handed back', async () => {
    const launcher: CdpLauncherLike = { connect: () => new Promise(() => undefined) };
    const stop = new AbortController();
    let released = 0;
    const driver = remoteBrowser({
      launcher,
      cdpUrl: () =>
        Promise.resolve({
          cdpUrl: 'wss://browsers.test/devtools',
          release: () => {
            released += 1;
            return Promise.resolve();
          },
        }),
    });
    const opening = outcome(driver.open(init(stop.signal)));
    await turns();
    stop.abort(stopped);
    expect(await opening).toBe(stopped);
    expect(released).toBe(1);
  });
});
