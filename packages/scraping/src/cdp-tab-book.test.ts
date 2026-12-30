// Whose a file is and which click a tab answers, once there is more than one tab. The order of the
// messages is Chrome 159's, watched: a tab is told of as it opens, the library's `popup` comes with
// its document, and a download names the frame it began in.

import { describe, expect, test } from 'bun:test';
import { noWaitClock } from '@ultimat3/core';
import { fakeCdpBrowser } from './cdp-fake-fixture';
import type { CdpPageLike } from './cdp-port';
import { tabBook } from './cdp-tab-book';
import { cdpTarget } from './cdp-target';
import { errorCode } from './failures';

const HOME = 'https://shop.test/';
const HTML = '<button id="a">a</button><button id="b">b</button>';

const codeOf = (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(
    () => undefined,
    (thrown: unknown) => errorCode(thrown) ?? String(thrown),
  );

/** A session on tab `T1`, and the tabs a site opens from it. */
const site = async (rules: readonly string[] = ['shop.test']) => {
  const browser = fakeCdpBrowser({ url: HOME, html: HTML });
  const target = await cdpTarget({
    browser,
    page: await browser.newPage(),
    rules: { allowHosts: rules },
    clock: noWaitClock,
  });
  const opens = (targetId: string, openerId = 'T1'): void =>
    browser.emitBrowser('Target.targetCreated', {
      targetInfo: { targetId, type: 'page', openerId },
    });
  /** The library's own event, 400 ms later on a slow page. */
  const told = async (
    targetId: string,
    init: Partial<Parameters<typeof fakeCdpBrowser>[0]> = {},
    asked: Promise<unknown> = Promise.resolve(),
  ): Promise<void> => {
    const url = `${HOME}${targetId}`;
    const page = await fakeCdpBrowser({ url, html: HTML, ...init }).newPage();
    browser.emitPage('popup', {
      ...page,
      createCDPSession: async () => ({
        send: async (method: string) => {
          await asked;
          return method === 'Target.getTargetInfo' ? { targetInfo: { targetId } } : {};
        },
        detach: () => Promise.resolve(),
      }),
    });
  };
  const popup = (timeoutMs = 100, signal?: AbortSignal) =>
    target.popup?.({ timeoutMs, signal }) ?? expect.unreachable('this target has no popup()');
  const downloads = (name: string, frameId: string): Promise<void> =>
    browser.emitDownload({
      url: `${HOME}${name}`,
      filename: name,
      body: name,
      disposition: 'attachment',
      frameId,
    });
  const fileOf = async (from: typeof target): Promise<string | undefined> =>
    from.download({ timeoutMs: 100 }).then(
      (file) => file.filename,
      (thrown: unknown) => errorCode(thrown),
    );
  return { browser, target, opens, told, popup, downloads, fileOf };
};

const NONE = 'X_SCRAPE_DOWNLOAD_TIMEOUT';

describe('unit · a file is the tab`s it began in', () => {
  test('the opener is not given a file its popup made, by a click or by itself', async () => {
    const { target, opens, told, popup, downloads, fileOf } = await site();
    await target.click('#a');
    opens('T2');
    await told('T2');
    const tab = await popup();
    await tab.click('#a');
    await downloads('clicked.csv', 'T2');
    expect([await fileOf(target), await fileOf(tab)]).toEqual([NONE, 'clicked.csv']);
    await downloads('by-itself.csv', 'T2');
    await downloads('of-the-opener.csv', 'T1');
    expect([await fileOf(target), await fileOf(tab)]).toEqual([
      'of-the-opener.csv',
      'by-itself.csv',
    ]);
  });

  test('a file the popup made before the run took it is still the popup`s', async () => {
    const { target, opens, told, popup, downloads, fileOf } = await site();
    await target.click('#a');
    opens('T2');
    await downloads('early.csv', 'T2');
    await told('T2');
    const tab = await popup();
    expect([await fileOf(target), await fileOf(tab)]).toEqual([NONE, 'early.csv']);
  });

  test('a tab nobody took is its opener`s: Chrome opens and closes one for a file link', async () => {
    const { browser, target, opens, told, popup, downloads, fileOf } = await site();
    await target.click('#a');
    opens('T2');
    await told('T2');
    const tab = await popup();
    await tab.click('#b');
    opens('T3', 'T2');
    await downloads('blank.csv', 'T3');
    browser.emitBrowser('Target.targetDestroyed', { targetId: 'T3' });
    expect([await fileOf(target), await fileOf(tab)]).toEqual([NONE, 'blank.csv']);
  });

  test('a file whose tab closed before the run read it is still that tab`s', async () => {
    const { browser, target, opens, told, popup, downloads, fileOf } = await site();
    await target.click('#a');
    opens('T2');
    await told('T2');
    const tab = await popup();
    await tab.click('#a');
    await downloads('receipt.csv', 'T2');
    browser.emitBrowser('Target.targetDestroyed', { targetId: 'T2' });
    expect([await fileOf(target), await fileOf(tab)]).toEqual([NONE, 'receipt.csv']);
  });

  test('one made by script is read in a tab of its own origin, before the run took it too', async () => {
    const { browser, target, opens, told, popup, fileOf } = await site(['shop.test', 'pay.test']);
    const url = 'blob:https://pay.test/5f0c';
    const saved = (frameId: string) =>
      browser.emitDownload({ url, filename: 'receipt.txt', body: '', frameId });
    await target.click('#a');
    opens('T2');
    // The file begins while the library has not told of the tab yet: only `T2` can read it.
    await saved('T2');
    await told('T2', { url: 'https://pay.test/', blobs: { [url]: 'made in the tab' } });
    const tab = await popup();
    const file = await tab.download({ timeoutMs: 100 });
    expect(new TextDecoder().decode(file.bytes)).toBe('made in the tab');
    expect(await fileOf(target)).toBe(NONE);
  });

  test('a click in one tab does not drop the file another waits for', async () => {
    const { target, opens, told, popup, downloads, fileOf } = await site();
    await target.click('#a');
    opens('T2');
    await told('T2');
    const tab = await popup();
    await target.click('#a');
    await downloads('kept.csv', 'T1');
    await tab.click('#b');
    expect([await fileOf(tab), await fileOf(target)]).toEqual([NONE, 'kept.csv']);
    // Its own next trigger does.
    await downloads('dropped.csv', 'T1');
    await target.click('#b');
    expect(await fileOf(target)).toBe(NONE);
  });
});

describe('unit · a tab answers the trigger that opened it', () => {
  test('one slow to load, told of after the next click, is not that click`s', async () => {
    const { target, opens, told, popup } = await site();
    await target.click('#a');
    opens('SLOW');
    await target.click('#b');
    await told('SLOW');
    expect(await codeOf(popup())).toBe('X_SCRAPE_TIMEOUT');
    opens('NEXT');
    await told('NEXT');
    expect((await popup()).url()).toBe(`${HOME}NEXT`);
  });

  test('two of one click are answered as they opened, whichever loads first', async () => {
    const { target, opens, told, popup } = await site();
    await target.click('#a');
    opens('A');
    opens('B');
    await told('B');
    await new Promise((next) => setImmediate(next));
    // `B` is there and known for the second tab, and the library has not told of `A` yet.
    const first = popup(5_000);
    await told('A');
    expect([(await first).url(), (await popup()).url()]).toEqual([`${HOME}A`, `${HOME}B`]);
  });

  test('one that never loads costs the wait, not the tab behind it; a closed one costs neither', async () => {
    const { browser, target, opens, told, popup } = await site();
    await target.click('#a');
    opens('EMPTY');
    opens('B');
    await told('B');
    expect((await popup(60)).url()).toBe(`${HOME}B`);
    await target.click('#a');
    opens('FILE');
    opens('C');
    await told('C');
    browser.emitBrowser('Target.targetDestroyed', { targetId: 'FILE' });
    expect((await popup(60_000)).url()).toBe(`${HOME}C`);
  });

  test('a run stopped while the browser is asked which tab it is has no tab', async () => {
    const { target, opens, told, popup } = await site();
    await target.click('#a');
    opens('T2');
    await told('T2', {}, new Promise(() => undefined));
    const stop = new AbortController();
    const waiting = codeOf(popup(60_000, stop.signal));
    stop.abort(new Error('stopped'));
    expect(await waiting).toContain('stopped');
    expect(await codeOf(popup(60))).toBe('X_SCRAPE_TIMEOUT');
  });

  test('a browser that names no tab answers by when it was told, as before', async () => {
    const { browser, target, popup } = await site();
    await target.click('#a');
    browser.emitPage('popup', await fakeCdpBrowser({ url: `${HOME}x`, html: HTML }).newPage());
    expect((await popup()).url()).toBe(`${HOME}x`);
  });
});

describe('unit · the tab in front', () => {
  const page = (send: () => Promise<unknown>) => {
    const calls: string[] = [];
    const session = {
      send: (method: string) => {
        calls.push(method);
        return send();
      },
      detach: () => Promise.resolve(void calls.push('detach')),
    };
    const like = { createCDPSession: () => Promise.resolve(session) } as unknown as CdpPageLike;
    return { like, calls };
  };

  test('a refused focus lets its session go, and is asked for again by the next verb', async () => {
    let refuse = true;
    const { like, calls } = page(() =>
      refuse ? Promise.reject(new Error('Target closed')) : Promise.resolve({}),
    );
    const tabs = tabBook({} as CdpPageLike);
    await tabs.toFront(like);
    refuse = false;
    await tabs.toFront(like);
    await tabs.toFront(like);
    expect(calls).toEqual(['Page.bringToFront', 'detach', 'Page.bringToFront', 'detach']);
  });

  test('a tab the site opens while one is brought forward is not forgotten', async () => {
    const tabs = tabBook({} as CdpPageLike);
    const { like, calls } = page(() => {
      if (calls.length === 1) tabs.opened('T2', 'T1');
      return Promise.resolve({});
    });
    await tabs.toFront(like);
    await tabs.toFront(like);
    expect(calls).toEqual(['Page.bringToFront', 'detach', 'Page.bringToFront', 'detach']);
  });
});
