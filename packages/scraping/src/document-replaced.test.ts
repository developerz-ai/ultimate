// A page being replaced is not a browser that went away. Measured on Chrome 159 with puppeteer
// 25.19: `click()` on a form's submit, then `waitFor()` on the page it leads to, ended 54 of 60
// runs as X_SCRAPE_BROWSER_UNREACHABLE. A read is asked again of the next page; an act never is.

import { describe, expect, test } from 'bun:test';
import { noWaitClock, structuredLogger } from '@ultimat3/core';
import type { FakeCdpPageInit } from './cdp-fake-fixture';
import { fakeCdpBrowser } from './cdp-fake-fixture';
import type { CompleteCdpBrowser, CompleteCdpPage } from './cdp-port';
import { isDocumentReplaced, reread, saysDocumentReplaced } from './document-replaced';
import type { ScrapeSession } from './driver';
import { localBrowser } from './driver-cdp';
import { errorCode } from './failures';

const GONE = 'Execution context was destroyed, most likely because of a navigation.';
const DETACHED = "Attempted to use detached Frame 'F1'.";

/** A browser whose page answers the next `times` evaluates as one between two documents does. */
const replacing = async (
  times: number,
  init: Partial<FakeCdpPageInit> = {},
  message = GONE,
  // Long, because a busy machine can take more than 200 ms over the first read: only a page that
  // never settles waits it out.
  timeoutMs = 4_000,
): Promise<{ session: ScrapeSession; asked: () => number; arm: () => void }> => {
  const browser = fakeCdpBrowser({
    url: 'https://shop.test/',
    html: '<p id="done">ok</p><p class="row">1</p>',
    ...init,
  });
  let left = 0;
  let asked = 0;
  const interrupted = async <T>(run: () => Promise<T>): Promise<T> => {
    asked += 1;
    if (left <= 0) return await run();
    left -= 1;
    return Promise.reject(new Error(message));
  };
  const inner = await browser.newPage();
  const page: CompleteCdpPage = {
    ...inner,
    evaluate: (expression) => interrupted(() => inner.evaluate(expression)),
    content: () => interrupted(() => inner.content()),
    frames: () =>
      inner.frames().map((frame) => ({
        ...frame,
        evaluate: (expression: string) => interrupted(() => frame.evaluate(expression)),
      })),
  };
  const launched: CompleteCdpBrowser = { ...browser, newPage: () => Promise.resolve(page) };
  const session = await localBrowser({
    launcher: { launch: () => Promise.resolve(launched) },
  }).open({
    name: 'orders',
    logger: structuredLogger({ writer: () => undefined }),
    rules: { allowHosts: ['shop.test'] },
    clock: noWaitClock,
    timeoutMs,
  });
  return {
    session,
    asked: () => asked,
    arm: () => {
      left = times;
      asked = 0;
    },
  };
};

const caught = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );

describe('unit · a read between two documents', () => {
  test('waitFor() goes on to the page a submit leads to', async () => {
    const { session, arm } = await replacing(3);
    arm();
    expect((await session.page.waitFor('#done', { state: 'attached' })).text).toBe('ok');
  });

  test('text(), values(), query(), count(), html() are asked again of the next page', async () => {
    const { session, arm } = await replacing(2);
    const { page } = session;
    const reads: readonly [() => Promise<unknown>, unknown][] = [
      [() => page.text('#done'), 'ok'],
      [async () => (await page.values('.row')).map((row) => row.text), ['1']],
      [async () => (await page.query('.row')).length, 1],
      [() => page.count('.row'), 1],
      [async () => (await page.html()).includes('id="done"'), true],
    ];
    for (const [read, answer] of reads) {
      arm();
      expect(await read()).toEqual(answer);
    }
  });

  test('the session the HTTP leg sends is read again too', async () => {
    const { session, arm } = await replacing(1, { storage: { token: 'abc' } });
    arm();
    expect((await session.page.session()).storage).toEqual({ token: 'abc' });
  });

  test('a frame its page loaded again is looked up again', async () => {
    const { session, arm } = await replacing(
      2,
      { frames: { pay: { url: 'https://shop.test/pay', html: '<b id="total">9</b>' } } },
      DETACHED,
    );
    arm();
    expect(await session.page.frame('pay').text('#total')).toBe('9');
  });

  test('evaluate() is sent ONCE, and says the page navigated', async () => {
    const { session, arm, asked } = await replacing(1);
    arm();
    const thrown = await caught(session.page.evaluate('document.forms[0].submit()'));
    expect([errorCode(thrown), isDocumentReplaced(thrown), asked()]).toEqual([
      'X_SCRAPE_BROWSER_UNREACHABLE',
      true,
      1,
    ]);
    expect((thrown as { cause: string }).cause).toContain('the page navigated while');
  });

  test('a page that never settles ends inside the read budget, with that failure', async () => {
    const { session, arm } = await replacing(Number.POSITIVE_INFINITY, {}, GONE, 200);
    arm();
    expect(isDocumentReplaced(await caught(session.page.text('#done')))).toBe(true);
  });

  test('a TAB that is gone is not a page being replaced: it is said at once', async () => {
    const { session, arm, asked } = await replacing(5, {}, DETACHED);
    arm();
    const thrown = await caught(session.page.text('#done'));
    expect([errorCode(thrown), isDocumentReplaced(thrown), asked()]).toEqual([
      'X_SCRAPE_BROWSER_UNREACHABLE',
      false,
      1,
    ]);
  });
});

describe('unit · reread', () => {
  const init = { clock: noWaitClock, timeoutMs: 200 };

  test('any other failure passes through on the first ask', async () => {
    let asks = 0;
    const thrown = await caught(
      reread(init, () => {
        asks += 1;
        return Promise.reject(new TypeError('Target closed'));
      }),
    );
    expect([asks, (thrown as Error).message]).toEqual([1, 'Target closed']);
  });

  test('the words of a dead browser are not those of a replaced document', () => {
    for (const words of ['Target closed', 'Session closed. Most likely the page has been closed.'])
      expect(saysDocumentReplaced(new Error(words), true)).toBe(false);
    expect(saysDocumentReplaced(new Error(GONE), false)).toBe(true);
    expect(saysDocumentReplaced(new Error(DETACHED), false)).toBe(false);
    expect(saysDocumentReplaced(new Error(DETACHED), true)).toBe(true);
  });
});
