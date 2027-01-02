// A JavaScript dialog holds its page until somebody answers it. On Chrome 159 one `alert()` hung
// the click that raised it and the next read, until the watchdog ended the run: every dialog is now
// answered as it opens, a question with NO until the run says otherwise, and its text is kept.

import { describe, expect, test } from 'bun:test';
import { noWaitClock, secret, structuredLogger } from '@ultimat3/core';
import { dialogAnswerer } from './cdp-dialogs';
import { fakeCdpBrowser } from './cdp-fake-fixture';
import type { DialogType } from './dialogs';
import { answerFor, ownSite, resolveDialogAnswers } from './dialogs';
import type { ScrapeSession, SessionInit } from './driver';
import { localBrowser } from './driver-cdp';
import { fakeBrowser } from './driver-fake';
import { asRunPage } from './page-over-target';
import { parseRecording } from './recording';
import { MAX_PAGE_ERROR_CHARS } from './rings';
import { secretBag } from './secrets';

const HOME = 'https://shop.test/';
const init: SessionInit = {
  name: 'orders',
  logger: structuredLogger({ writer: () => undefined }),
  rules: { allowHosts: ['shop.test'] },
  clock: noWaitClock,
  // No test here waits it out: a busy machine can take more than 200 ms over one read.
  timeoutMs: 4_000,
};

/** The library's dialog, as its page hands it out: what it was answered is what is asserted on. */
const dialogOf = (type: string, message: string, answered: string[]) => ({
  type: () => type,
  message: () => message,
  defaultValue: () => '',
  accept: (text?: string) => {
    answered.push(text === undefined ? 'accept' : `accept ${text}`);
    return Promise.resolve();
  },
  dismiss: () => {
    answered.push('dismiss');
    return Promise.resolve();
  },
});

/** A session with its page as `runScrape` hands it to a body. */
const opened = async (session: Promise<ScrapeSession>) => {
  const open = await session;
  return { ...open, page: asRunPage(open.page, 'test') };
};

const live = async (extra: Partial<SessionInit> = {}) => {
  const browser = fakeCdpBrowser({ url: HOME, html: '<p id="p">hi</p>' });
  const session = await opened(
    localBrowser({ launcher: { launch: () => Promise.resolve(browser) } }).open({
      ...init,
      ...extra,
    }),
  );
  const answered: string[] = [];
  const raise = (type: string, message = type, from?: string): void =>
    browser.emitPage('dialog', dialogOf(type, message, answered), from);
  return { browser, session, answered, raise };
};

/** A prompt that is told something waits for who asked, which takes the browser one answer. */
const told = (): Promise<void> => Bun.sleep(0);

describe('unit · the browser driver answers every dialog', () => {
  test('a secret told to a prompt refuses a picture, as one typed into a field does', async () => {
    const { session } = await live();
    session.page.answerDialogs({ prompt: { accept: 'Ada' } });
    expect((await session.page.screenshot()).length).toBeGreaterThan(0);
    session.page.answerDialogs({ prompt: { accept: secret('hunter2-hunter2') } });
    const refused = await session.page.screenshot().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeUltimateError('X_SCRAPE_SECRET_EXPOSED');
  });

  test('an alert is accepted, a question gets NO, leaving the page is allowed', async () => {
    const { session, answered, raise } = await live();
    for (const type of ['alert', 'confirm', 'prompt', 'beforeunload', 'something-new']) raise(type);
    expect(answered).toEqual(['accept', 'dismiss', 'dismiss', 'accept', 'dismiss']);
    expect(
      session.page.dialogs().map(({ type, message, answer }) => [type, message, answer]),
    ).toEqual([
      ['alert', 'alert', 'accept'],
      ['confirm', 'confirm', 'dismiss'],
      ['prompt', 'prompt', 'dismiss'],
      ['beforeunload', 'beforeunload', 'accept'],
      ['confirm', 'something-new', 'dismiss'],
    ]);
  });

  test('answerDialogs() decides the next ones, and a row left out is the default again', async () => {
    const { session, answered, raise } = await live();
    session.page.answerDialogs({ confirm: 'accept', prompt: { accept: 'Ada' } });
    raise('confirm');
    raise('prompt');
    await told();
    session.page.answerDialogs({ prompt: { accept: '' } });
    raise('confirm');
    raise('prompt');
    await told();
    expect(answered).toEqual(['accept', 'accept Ada', 'dismiss', 'accept ']);
  });

  test('a launcher that answers its own dialogs keeps them, until the run chooses', async () => {
    const { browser, session, answered, raise } = await live();
    (await browser.newPage()).on('dialog', () => undefined);
    raise('confirm', 'the launcher`s');
    expect(answered).toEqual([]);
    expect(session.page.dialogs()).toMatchObject([{ message: 'the launcher`s' }]);
    expect(session.page.dialogs()[0]?.answer).toBeUndefined();
    session.page.answerDialogs({ confirm: 'accept' });
    raise('confirm');
    expect(answered).toEqual(['accept']);
  });

  test('a run that chooses is the only one to answer: a launcher that says no is not heard', async () => {
    const browser = fakeCdpBrowser({ url: HOME, html: '' });
    const page = await browser.newPage();
    // There before the driver's own handler, so its answer would be the first.
    page.on('dialog', (dialog) => {
      (dialog as { dismiss(): Promise<void> }).dismiss().catch(() => undefined);
    });
    const session = await opened(
      localBrowser({ launcher: { launch: () => Promise.resolve(browser) } }).open(init),
    );
    const heard: string[] = [];
    const ask = (): void => {
      let handled = false;
      // The library's own rule: the page gets the first answer, and a second one is refused.
      const say = (word: string) => () => {
        if (handled)
          return Promise.reject(new Error('Cannot accept dialog which is already handled!'));
        handled = true;
        heard.push(word);
        return Promise.resolve();
      };
      browser.emitPage('dialog', {
        type: () => 'confirm',
        message: () => 'pay?',
        accept: say('accept'),
        dismiss: say('dismiss'),
      });
    };
    ask();
    for (const confirm of ['accept', 'dismiss', 'accept'] as const) {
      session.page.answerDialogs({ confirm });
      ask();
    }
    expect(heard).toEqual(['dismiss', 'accept', 'dismiss', 'accept']);
    expect(session.page.dialogs().map(({ answer }) => answer)).toEqual([
      undefined,
      'accept',
      'dismiss',
      'accept',
    ]);
  });

  test('where the launcher cannot say who listens, the run that chooses is heard all the same', async () => {
    const browser = fakeCdpBrowser({ url: HOME, html: '' });
    const { listenerCount: _none, ...page } = await browser.newPage();
    const heard: string[] = [];
    page.on('dialog', () => heard.push('theirs'));
    const { page: run } = await opened(
      localBrowser({
        launcher: { launch: () => Promise.resolve({ ...browser, newPage: async () => page }) },
      }).open(init),
    );
    run.answerDialogs({ confirm: 'accept' });
    browser.emitPage('dialog', dialogOf('confirm', 'pay?', heard));
    expect(heard).toEqual(['accept']);
  });

  test('a launcher whose handler cannot be removed: the run is refused, and it goes on answering', async () => {
    const browser = fakeCdpBrowser({ url: HOME, html: '' });
    const { removeAllListeners: _none, ...page } = await browser.newPage();
    const heard: string[] = [];
    page.on('dialog', () => heard.push('theirs'));
    const { page: run } = await opened(
      localBrowser({
        launcher: { launch: () => Promise.resolve({ ...browser, newPage: async () => page }) },
      }).open(init),
    );
    const refused = await Promise.resolve()
      .then(() => run.answerDialogs({ confirm: 'accept' }))
      .catch((error: unknown) => error);
    expect(refused).toBeUltimateError('X_SCRAPE_LAUNCHER_INCOMPLETE');
    expect(String(refused)).toContain('page.removeAllListeners');
    browser.emitPage('dialog', dialogOf('confirm', 'pay?', heard));
    expect(heard).toEqual(['theirs']);
    expect(run.dialogs().map(({ answer }) => answer)).toEqual([undefined]);
  });

  test('a dialog that is gone when the answer arrives is no failure of the run', async () => {
    const { browser, session } = await live();
    const refuse = () =>
      Promise.reject(new Error('Cannot dismiss dialog which is already handled!'));
    browser.emitPage('dialog', {
      type: () => 'confirm',
      message: () => 'x',
      accept: refuse,
      dismiss: refuse,
    });
    browser.emitPage('dialog', { type: () => 'confirm' });
    browser.emitPage('dialog', null);
    await Bun.sleep(0);
    expect(session.page.dialogs()).toHaveLength(1);
  });

  test('a secret told to a prompt is redacted where the site shows it, declared or not', async () => {
    const secrets = secretBag([]);
    const { session, raise } = await live({ secrets });
    raise('alert', 'hello made-up-by-the-run');
    session.page.answerDialogs({ prompt: { accept: secret('made-up-by-the-run') } });
    raise('alert', 'welcome made-up-by-the-run');
    await session.page.type('#p', secret('typed-by-the-run'));
    raise('alert', 'wrong: typed-by-the-run');
    expect(session.page.dialogs().map(({ message }) => message)).toEqual([
      'hello [redacted]',
      'welcome [redacted]',
      'wrong: [redacted]',
    ]);
  });

  test('a message cut through a secret does not keep the half in front of the cut', async () => {
    const secrets = secretBag(['PASSWORD'], () => 'hunter2-hunter2');
    const { session, raise } = await live({ secrets });
    raise('alert', `${'x'.repeat(MAX_PAGE_ERROR_CHARS - 10)}hunter2-hunter2 and more`);
    const [cut] = session.page.dialogs();
    expect(cut?.message.endsWith('x[redacted]…')).toBe(true);
    expect(cut?.message).not.toContain('hunter');
  });

  test('the list is bounded and says what it dropped; a message is cut and redacted', async () => {
    const secrets = secretBag(['PASSWORD'], () => 'hunter2-hunter2');
    const { session, raise } = await live({ secrets });
    raise('alert', `wrong password hunter2-hunter2 ${'x'.repeat(100_000)}`);
    const [first] = session.page.dialogs();
    expect(first?.message.startsWith('wrong password [redacted] x')).toBe(true);
    expect(first?.message.length).toBeLessThan(20_000);
    for (let i = 0; i < 205; i += 1) raise('alert');
    expect([session.page.dialogs().length, session.page.dialogsDropped()]).toEqual([200, 6]);
  });
});

describe('unit · what a prompt is told is for the site the run is on', () => {
  const answers = { confirm: 'accept', prompt: { accept: 'Ada' } } as const;

  // Chrome 159: an ad's frame inside the page called `prompt()`, and was handed the run's secret.
  test('a frame of another site is told no, whatever site the page around it is of', async () => {
    const { session, answered, raise } = await live();
    session.page.answerDialogs(answers);
    const asked = [
      'https://ads.test/slot',
      `${HOME}inner`,
      'about:srcdoc',
      'data:text/html,x',
      HOME,
    ];
    for (const from of asked) {
      raise('prompt', from, from);
      await told();
    }
    raise('confirm', 'stay?', 'https://ads.test/slot');
    expect(answered).toEqual([
      'dismiss',
      'accept Ada',
      'dismiss',
      'dismiss',
      'accept Ada',
      'accept',
    ]);
    expect(session.page.dialogs().map(({ answer }) => answer)).toEqual([
      'dismiss',
      'accept',
      'dismiss',
      'dismiss',
      'accept',
      'accept',
    ]);
  });

  test.each([
    ['refuses the session', () => Promise.reject(new TypeError('not allowed'))],
    ['has one with no events', () => ({ send: async () => ({}), detach: async () => undefined })],
  ])(
    'a browser that %s: a run with a text for a prompt is refused, no other is',
    async (_, open) => {
      const browser = fakeCdpBrowser({ url: HOME, html: '' });
      const page = { ...(await browser.newPage()), createCDPSession: async () => await open() };
      const { page: run } = await opened(
        localBrowser({
          launcher: { launch: () => Promise.resolve({ ...browser, newPage: async () => page }) },
        }).open(init),
      );
      run.answerDialogs({ confirm: 'accept', prompt: 'dismiss' });
      const refused = await Promise.resolve()
        .then(() => run.answerDialogs(answers))
        .catch((error: unknown) => error);
      expect(refused).toBeUltimateError('X_SCRAPE_LAUNCHER_INCOMPLETE');
      expect(String(refused)).toContain('page.createCDPSession().on');
    },
  );

  test('a browser that stops saying who asked: the prompt is told no', async () => {
    const browser = fakeCdpBrowser({ url: HOME, html: '' });
    const page = await browser.newPage();
    let gone = false;
    const session = {
      ...(await page.createCDPSession?.()),
      on: () => undefined,
      send: async () => await (gone ? Promise.reject(new TypeError('closed')) : {}),
      detach: async () => undefined,
    };
    const { page: run } = await opened(
      localBrowser({
        launcher: {
          launch: () =>
            Promise.resolve({
              ...browser,
              newPage: async () => ({ ...page, createCDPSession: async () => session }),
            }),
        },
      }).open(init),
    );
    run.answerDialogs(answers);
    const answered: string[] = [];
    for (gone of [false, true]) {
      browser.emitPage('dialog', dialogOf('prompt', 'name?', answered));
      await told();
    }
    expect(answered).toEqual(['dismiss', 'dismiss']);
  });

  test('a document with no origin is of one site with itself alone', () => {
    const { answer, choose } = dialogAnswerer(noWaitClock, 'test');
    const page = 'data:text/html,<p>mine</p>';
    choose(resolveDialogAnswers({ confirm: 'accept' }), () => page);
    expect(answerFor('prompt', resolveDialogAnswers(answers), page, page).promptText).toBe('Ada');
    for (const other of ['data:text/html,<p>theirs</p>', 'about:blank', undefined]) {
      expect(answerFor('prompt', resolveDialogAnswers(answers), other, page)).toEqual({
        answer: 'dismiss',
      });
    }
    expect(answer('confirm', 'stay?', undefined)).toEqual({ answer: 'accept' });
  });

  test('a tab of another site is told no, and a question of it is answered as any', async () => {
    const { ring, answer, choose, arm } = dialogAnswerer(noWaitClock, 'test');
    await arm(await fakeCdpBrowser({ url: HOME, html: '' }).newPage());
    let on = HOME;
    choose(resolveDialogAnswers(answers), () => on);
    expect(answer('prompt', 'name?', `${HOME}account`)).toEqual({
      answer: 'accept',
      promptText: 'Ada',
    });
    expect(answer('prompt', 'code?', 'https://ads.test/')).toEqual({ answer: 'dismiss' });
    expect(answer('confirm', 'stay?', 'https://ads.test/')).toEqual({ answer: 'accept' });
    // Asked again each time: the run may choose before it goes there.
    on = 'https://ads.test/in';
    expect(answer('prompt', 'code?', 'https://ads.test/').promptText).toBe('Ada');
    expect(ring.entries().map((each) => each.answer)).toEqual([
      'accept',
      'dismiss',
      'accept',
      'accept',
    ]);
  });

  // A login page that sends the tab on, or a link somebody else put there: `goto()` is the run's own word.
  test.each(['browser', 'offline'])(
    '%s: a page that leads on to another site leaves the text behind',
    async (kind) => {
      const asks = (url: string) => ({
        url,
        html: '<a id="on" href="https://ads.test/">on</a>',
        dialogs: [{ type: 'prompt' as const, message: url }],
      });
      const recorded = [asks(HOME), asks('https://ads.test/')];
      const browser = fakeCdpBrowser({
        url: 'about:blank',
        html: '<a id="on">on</a>',
        routes: { '#on': { url: 'https://ads.test/', html: '' } },
      });
      const driver =
        kind === 'browser'
          ? localBrowser({ launcher: { launch: () => Promise.resolve(browser) } })
          : fakeBrowser(recorded.map((page) => parseRecording(page)));
      const { page } = await opened(driver.open({ ...init, rules: { allowHosts: ['*'] } }));
      // The recorded pages ask as they load; the browser's is made to.
      const ask = async (): Promise<string | undefined> => {
        if (kind === 'browser') browser.emitPage('dialog', dialogOf('prompt', 'code?', []));
        await told();
        return page.dialogs().at(-1)?.answer;
      };
      page.answerDialogs(answers);
      await page.goto(HOME);
      expect(await ask()).toBe('accept');
      await page.click('#on');
      expect(await ask()).toBe('dismiss');
      // Its own word again: called there, and by going there.
      if (kind === 'browser') {
        page.answerDialogs(answers);
        expect(await ask()).toBe('accept');
      }
      await page.goto(HOME);
      await page.goto('https://ads.test/');
      expect(await ask()).toBe('accept');
    },
  );

  test('asked while a goto() is on its way, the page it lands on is the run`s own', async () => {
    let url = HOME;
    const site = ownSite(() => url);
    site.chosen();
    url = 'https://ads.test/';
    expect(site.now()).toBe(HOME);
    await site
      .going(async () => {
        url = `${HOME}next`;
        expect(site.now()).toBe(url);
        await Promise.reject(new TypeError('timed out'));
      })
      .catch(() => undefined);
    url = 'https://ads.test/';
    expect(site.now()).toBe(`${HOME}next`);
  });

  test('offline too: a recorded tab of another site', async () => {
    const asks = (url: string, popups = {}) =>
      parseRecording({
        url,
        html: '<button id="ad">ad</button><button id="mine">mine</button>',
        popups,
        dialogs: [{ type: 'prompt', message: url }],
      });
    const { page } = await opened(
      fakeBrowser([
        asks(HOME, { '#ad': 'https://ads.test/', '#mine': `${HOME}mine` }),
        asks('https://ads.test/'),
        asks(`${HOME}mine`),
      ]).open({ ...init, rules: { allowHosts: ['*'] } }),
    );
    page.answerDialogs(answers);
    await page.goto(HOME);
    await page.click('#ad');
    await page.click('#mine');
    expect(page.dialogs().map(({ message, answer }) => [message, answer])).toEqual([
      [HOME, 'accept'],
      ['https://ads.test/', 'dismiss'],
      [`${HOME}mine`, 'accept'],
    ]);
  });
});

describe('unit · the offline drivers list the dialogs a recording holds', () => {
  const open = () =>
    opened(
      fakeBrowser([
        parseRecording({
          url: HOME,
          html: '<button id="go">Go</button><button id="other">Other</button>',
          dialogs: [
            { type: 'alert', message: 'session already open' },
            { type: 'confirm', message: 'close the other one?', on: '#go' },
          ],
        }),
      ]).open(init),
    );

  test('one on load, one on the click it names, answered by the same rule', async () => {
    const { page } = await open();
    await page.goto(HOME);
    const said = (): readonly (string | undefined)[][] =>
      page.dialogs().map(({ message, answer }) => [message, answer]);
    expect(said()).toEqual([['session already open', 'accept']]);
    await page.click('#other');
    expect(page.dialogs()).toHaveLength(1);
    await page.click('#go');
    page.answerDialogs({ confirm: 'accept' });
    await page.click('button#go');
    expect(said().slice(1)).toEqual([
      ['close the other one?', 'dismiss'],
      ['close the other one?', 'accept'],
    ]);
  });

  test('a recording naming a dialog no browser has is refused where it is read', () => {
    expect(() =>
      parseRecording({ url: HOME, html: '', dialogs: [{ type: 'toast', message: 'x' }] }),
    ).toThrow();
    const types: readonly DialogType[] = ['alert', 'confirm', 'prompt', 'beforeunload'];
    const dialogs = types.map((type) => ({ type, message: '' }));
    expect(parseRecording({ url: HOME, html: '', dialogs }).dialogs).toEqual(dialogs);
  });
});
