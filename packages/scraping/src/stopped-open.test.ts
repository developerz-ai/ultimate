// A run stopped while its browser is still being opened: a page that never comes, or a provider that
// never answers, held the worker for the library's own three minutes and then ran the whole body.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no synchronous directory check.
import { existsSync } from 'node:fs';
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

/** A browser that opens no page and does not close either: a wedged one does both. */
const wedged = (kills: number[] = []): CdpBrowserLike => ({
  ...fakeCdpLauncher({ url: 'https://shop.test/', html: '' }).browser,
  newPage: () => new Promise(() => undefined),
  close: () => new Promise(() => undefined),
  process: () => ({ kill: (signal) => kills.push(Number(signal)) > 0 }),
});

describe('unit · a run stopped while its browser opens', () => {
  test('a browser that will not close either: killed at the ceiling, and the stop answers', async () => {
    const kills: number[] = [];
    const browser = wedged(kills);
    const stop = new AbortController();
    const driver = localBrowser({
      launcher: { launch: () => Promise.resolve(browser) },
      graceMs: 1,
    });
    const opening = outcome(driver.open(init(stop.signal)));
    await turns();
    stop.abort(stopped);
    expect(await opening).toBe(stopped);
    expect(kills).toEqual([9]);
  });

  test('one that refuses its page and will not close: killed, and the refusal answers', async () => {
    const kills: number[] = [];
    const browser = {
      ...wedged(kills),
      newPage: () => Promise.reject(new TypeError('no more tabs')),
    };
    const driver = localBrowser({
      launcher: { launch: () => Promise.resolve(browser) },
      graceMs: 1,
    });
    const refused = await outcome(driver.open(init(new AbortController().signal)));
    expect(refused).toBeUltimateError('X_SCRAPE_BROWSER_UNREACHABLE');
    expect(kills).toEqual([9]);
  });

  test('one that comes after the stop and will not close: killed, and its profile goes', async () => {
    const kills: number[] = [];
    const late = Promise.withResolvers<CdpBrowserLike>();
    const asked = Promise.withResolvers<string>();
    const launcher: CdpLauncherLike = {
      launch: (options) => {
        asked.resolve(String(options['userDataDir']));
        return late.promise;
      },
    };
    const stop = new AbortController();
    const opening = outcome(localBrowser({ launcher, graceMs: 1 }).open(init(stop.signal)));
    const profile = await asked.promise;
    stop.abort(stopped);
    expect(await opening).toBe(stopped);
    late.resolve(wedged(kills));
    const until = performance.now() + 5_000;
    while (existsSync(profile)) {
      if (performance.now() > until) expect.unreachable(`${profile} is still there`);
      await turns();
    }
    expect(kills).toEqual([9]);
  });

  test('a stop the launch itself causes is heard: nobody waits for a browser that never comes', async () => {
    const stop = new AbortController();
    const launcher: CdpLauncherLike = {
      launch: () => {
        stop.abort(stopped);
        return new Promise(() => undefined);
      },
    };
    expect(await outcome(localBrowser({ launcher }).open(init(stop.signal)))).toBe(stopped);
  });

  test('a rented one: its socket is closed, and only then is the rental handed back', async () => {
    const order: string[] = [];
    const launcher: CdpLauncherLike = {
      connect: (options) => {
        const transport = options['transport'] as { onclose?: () => void };
        transport.onclose = () => void order.push('socket closed');
        return Promise.resolve(wedged());
      },
    };
    const release = (): Promise<void> => Promise.resolve(void order.push('handed back'));
    const stop = new AbortController();
    const driver = remoteBrowser({
      launcher,
      graceMs: 1,
      cdpUrl: () => Promise.resolve({ cdpUrl: 'wss://browsers.test/devtools', release }),
    });
    const opening = outcome(driver.open(init(stop.signal)));
    await turns();
    stop.abort(stopped);
    expect(await opening).toBe(stopped);
    expect(order).toEqual(['socket closed', 'handed back']);
  });

  test('a session whose browser will not close ends the same way', async () => {
    const order: string[] = [];
    const { browser } = fakeCdpLauncher({ url: 'https://shop.test/', html: '' });
    const launcher: CdpLauncherLike = {
      connect: (options) => {
        const transport = options['transport'] as { onclose?: () => void };
        transport.onclose = () => void order.push('socket closed');
        return Promise.resolve({ ...browser, close: wedged().close });
      },
    };
    const release = (): Promise<void> => Promise.resolve(void order.push('handed back'));
    const session = await remoteBrowser({
      launcher,
      graceMs: 1,
      cdpUrl: () => Promise.resolve({ cdpUrl: 'wss://browsers.test/devtools', release }),
    }).open(init(new AbortController().signal));
    await session.close();
    expect(order).toEqual(['socket closed', 'handed back']);
  });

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
