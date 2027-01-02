// Whose a file is and which click a tab answers, once there is more than one tab. Each row is an
// interleaving: the messages are Chrome 159's, a tab told of as it opens, the library's `popup` with
// its document, a download by the frame it began in, a script's file read some time after it began.

import { describe, expect, test } from 'bun:test';
import { noWaitClock } from '@ultimat3/core';
import type { FakeCdpBrowser } from './cdp-fake-fixture';
import { fakeCdpBrowser } from './cdp-fake-fixture';
import type { CdpPageLike } from './cdp-port';
import { MAX_CLOSED_TABS, tabBook } from './cdp-tab-book';
import { cdpTarget } from './cdp-target';
import { errorCode } from './failures';
import type { ScrapeTarget } from './target';

const HOME = 'https://shop.test/';
const HTML = '<button id="a">a</button>';
/** What `= none` waits for, in real milliseconds, and what an answer is given. */
const [SHORT, LONG] = [30, 5_000];

const turn = (): Promise<void> => new Promise((next) => setImmediate(next));

/** A session on tab `T1`, driven a step at a time. A tab's own frame has its name, a child `A/ad`. */
const site = async () => {
  const fakes = new Map<string, FakeCdpBrowser>();
  const reads = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();
  const page = async (name: string, over: Partial<CdpPageLike> = {}): Promise<CdpPageLike> => {
    const fake = fakeCdpBrowser({ url: `${HOME}${name}`, html: HTML });
    fakes.set(name, fake);
    const inner = await fake.newPage();
    return {
      ...inner,
      frames: () =>
        [name, `${name}/ad`].flatMap((_id) => inner.frames().map((frame) => ({ ...frame, _id }))),
      evaluate: (expression) => {
        const read = /blob:https:\/\/shop\.test\/(\w+)/.exec(expression)?.[1];
        return read === undefined
          ? inner.evaluate(expression)
          : (reads.get(read)?.promise ?? expect.unreachable(`${read} never began`));
      },
      createCDPSession: async () => ({
        send: async (method: string) =>
          method === 'Target.getTargetInfo' ? { targetInfo: { targetId: name } } : {},
        detach: () => Promise.resolve(),
      }),
      ...over,
    };
  };
  const first = await page('T1');
  const browser = fakes.get('T1') ?? expect.unreachable('no first tab');
  const targets = new Map<string, ScrapeTarget>([
    [
      'T1',
      await cdpTarget({ browser, page: first, rules: { allowHosts: ['*'] }, clock: noWaitClock }),
    ],
  ]);
  const target = (name: string): ScrapeTarget =>
    targets.get(name) ?? expect.unreachable(`${name} was never taken`);
  const openers = new Map<string, string>();
  const told = async (
    name: string,
    over?: Partial<CdpPageLike>,
    from = openers.get(name) ?? 'T1',
  ): Promise<void> => {
    const popup = await page(name, over);
    fakes.get(from)?.emitPage('popup', popup);
    await turn();
  };
  const popup = async (from: string, timeoutMs: number, signal?: AbortSignal): Promise<string> => {
    const ask = target(from).popup ?? expect.unreachable('this target has no popup()');
    try {
      const tab = await ask({ timeoutMs, signal });
      const name = tab.url().slice(HOME.length);
      targets.set(name, tab);
      return name;
    } catch (error) {
      return errorCode(error) === 'X_SCRAPE_TIMEOUT' ? 'none' : String(error);
    }
  };
  const download = (from: string, timeoutMs: number): Promise<string> =>
    target(from)
      .download({ timeoutMs })
      .then(
        ({ filename }) => filename,
        (error) => (errorCode(error) === 'X_SCRAPE_DOWNLOAD_TIMEOUT' ? 'none' : String(error)),
      );
  const asked: Promise<string>[] = [];
  const verbs: Readonly<Record<string, (what: string, where: string) => unknown>> = {
    click: (tab) => target(tab).click('#a'),
    goto: (tab) => target(tab).goto(HOME, { timeoutMs: LONG }),
    open: (name, opener) => {
      openers.set(name, opener);
      browser.emitBrowser('Target.targetCreated', {
        targetInfo: { targetId: name, type: 'page', openerId: opener },
      });
    },
    told: (name) => told(name),
    close: (name) => browser.emitBrowser('Target.targetDestroyed', { targetId: name }),
    /** As the library says it, which is all there is where the browser tells of no tab. */
    gone: (name) => fakes.get(name)?.emitPage('close', undefined),
    file: (name, frameId) =>
      browser.emitDownload({ url: HOME + name, filename: name, body: name, frameId }),
    begin: (name, frameId) => {
      reads.set(name, Promise.withResolvers<string>());
      const url = `blob:https://shop.test/${name}`;
      return browser.emitDownload({ url, filename: name, body: '', frameId });
    },
    read: (name) => reads.get(name)?.resolve(btoa(name)),
    ask: (tab) => void asked.push(popup(tab, LONG)),
    got: async (name) => expect(await asked.shift()).toBe(name),
    'popup()': async (from, name) => {
      expect(`${from}: ${await popup(from, name === 'none' ? SHORT : LONG)}`).toBe(
        `${from}: ${name}`,
      );
    },
    'late popup()': async (from, name) => expect(await popup(from, SHORT)).toBe(name),
    'download()': async (from, name) => {
      const file = await download(from, name === 'none' ? SHORT : LONG);
      expect(`${from}: ${file}`).toBe(`${from}: ${name}`);
    },
  };
  /** `click T1; open A in T1; T1 popup() = A`: the verb, what, and where it is or what it answers. */
  const play = async (script: string): Promise<void> => {
    for (const step of script.split(';').map((each) => each.trim())) {
      const asks = /^(\S+) ((?:late )?\w+\(\)) = (\S+)$/.exec(step);
      const [verb = '', what = '', , where = 'T1'] =
        asks === null ? step.split(' ') : [asks[2], asks[1], '=', asks[3]];
      const act = verbs[verb] ?? expect.unreachable(`no such step: ${step}`);
      await act(what, where);
      await turn();
    }
  };
  return { browser, play, popup, told };
};

const TAKEN = 'click T1; open A in T1; told A; T1 popup() = A';

describe('unit · a file is the tab`s it began in, and the one that began last is the answer', () => {
  test.each([
    [
      'its popup made it, by a click',
      `${TAKEN}; click A; file f in A; T1 download() = none; A download() = f`,
    ],
    [
      'each tab has its own',
      `${TAKEN}; file f in A; file g in T1; T1 download() = g; A download() = f`,
    ],
    [
      'the popup made it before the run took it',
      'click T1; open A in T1; file f in A; told A; T1 popup() = A; T1 download() = none; A download() = f',
    ],
    [
      'a tab nobody took',
      `${TAKEN}; click A; open B in A; file f in B; close B; T1 download() = none; A download() = f`,
    ],
    [
      'its tab has closed since',
      `${TAKEN}; click A; file f in A; close A; T1 download() = none; A download() = f`,
    ],
    [
      'a frame of the first tab, after a click in the popup',
      `${TAKEN}; click A; file f in T1/ad; A download() = none; T1 download() = f`,
    ],
    [
      'a frame of the popup, before the run took it',
      'click T1; open A in T1; told A; file f in A/ad; T1 popup() = A; T1 download() = none; A download() = f',
    ],
    ['a frame nobody knows', 'click T1; file f in elsewhere; T1 download() = f'],
    [
      'its tab, which nobody took, had closed by then',
      `${TAKEN}; click A; open B in A; close B; file f in B; T1 download() = none; A download() = f`,
    ],
    [
      'two, the older read last',
      'click T1; begin a in T1; begin b in T1; read b; read a; T1 download() = b; T1 download() = none',
    ],
    [
      'two, the older read after the answer',
      'click T1; begin a in T1; begin b in T1; read b; T1 download() = b; read a; T1 download() = none',
    ],
    [
      'two, the newer read after the answer',
      'click T1; begin a in T1; begin b in T1; read a; T1 download() = a; read b; T1 download() = b',
    ],
    [
      'begun before a click, read after it',
      'click T1; begin a in T1; click T1; read a; T1 download() = none',
    ],
    [
      'a click in one tab, a file in the other',
      `${TAKEN}; file f in T1; click A; A download() = none; T1 download() = f; file g in T1; click T1; T1 download() = none`,
    ],
    [
      'the opener is answered first, then the tab is taken',
      'click T1; open A in T1; file f in A; file g in T1; T1 download() = g; told A; T1 popup() = A; A download() = f',
    ],
  ])('%s', async (_what, script) => {
    await (await site()).play(script);
  });
});

describe('unit · a tab answers the trigger that opened it, in the order they opened, once', () => {
  test.each([
    [
      'one slow to load is not the next click`s',
      'click T1; open S in T1; click T1; told S; T1 popup() = none; open N in T1; told N; T1 popup() = N',
    ],
    [
      'the second loads first',
      'click T1; open A in T1; open B in T1; told B; ask T1; told A; got A; T1 popup() = B; T1 popup() = none',
    ],
    ['the first never loads', 'click T1; open E in T1; open B in T1; told B; T1 late popup() = B'],
    [
      'the first closed before it loaded',
      'click T1; open F in T1; open B in T1; told B; ask T1; close F; got B',
    ],
    [
      'the first closed before it was asked for',
      'click T1; open A in T1; told A; open B in T1; told B; close A; T1 popup() = B; T1 popup() = none',
    ],
    ['told of after it closed', 'click T1; open A in T1; close A; told A; T1 popup() = none'],
    [
      'it opened one before the run took it',
      'click T1; open A in T1; told A; open C in A; told C; T1 popup() = A; T1 popup() = none; A popup() = C',
    ],
    [
      'a file taken in between',
      'click T1; open A in T1; file f in T1; T1 download() = f; told A; T1 popup() = A',
    ],
    [
      'asked for twice at once',
      'click T1; open A in T1; told A; open B in T1; told B; ask T1; ask T1; got A; got B',
    ],
    [
      'ten of one click',
      `click T1; ${Array.from('ABCDEFGHIJ', (name) => `open ${name} in T1; told ${name}`).join('; ')}; T1 popup() = A; T1 popup() = B`,
    ],
    [
      'its opener had closed by the time it was told of',
      'click T1; open A in T1; told A; close A; open B in A; told B; T1 popup() = none',
    ],
    [
      'asked for before the next click, and loaded after it',
      'click T1; open A in T1; ask T1; click T1; open B in T1; told B; told A; got A; T1 popup() = B',
    ],
    ['asked for before the click that opens it', 'ask T1; click T1; open A in T1; told A; got A'],
    [
      'asked for before the click that opens it, behind a click that opened none',
      'click T1; ask T1; click T1; open A in T1; told A; got A',
    ],
    [
      'asked for between the navigation and the click that opens it',
      'click T1; goto T1; ask T1; click T1; open A in T1; told A; got A',
    ],
    [
      'one that closed, in a browser that tells of no tab',
      'click T1; told A; told B; gone A; T1 popup() = B; T1 popup() = none',
    ],
    [
      'closed by the word of both',
      'click T1; open A in T1; told A; gone A; close A; open B in T1; told B; T1 popup() = B',
    ],
    [
      'a browser that tells of no tab',
      'click T1; told A; told B; T1 popup() = A; T1 popup() = B; file f in A; T1 download() = none; A download() = f',
    ],
  ])('%s', async (_what, script) => {
    await (await site()).play(script);
  });

  test('one the library says is closed while it is asked which tab it is, is closed', async () => {
    const { play, told } = await site();
    const named = Promise.withResolvers<void>();
    const session = {
      send: () => named.promise.then(() => ({ targetInfo: { targetId: 'A' } })),
      detach: () => Promise.resolve(),
    };
    await play('click T1; open A in T1');
    await told('A', { createCDPSession: async () => session });
    // The browser's own word of it, `Target.targetDestroyed`, is still on its way.
    await play('gone A');
    named.resolve();
    await play('T1 popup() = none; open B in T1; told B; T1 popup() = B; close A');
  });

  test('a run stopped while the browser is asked which tab it is has no tab', async () => {
    const { play, popup, told } = await site();
    await play('click T1; open A in T1');
    await told('A', { createCDPSession: () => new Promise(() => undefined) });
    const stop = new AbortController();
    const waiting = popup('T1', 60_000, stop.signal);
    stop.abort(new Error('stopped'));
    expect(await waiting).toContain('stopped');
    expect(await popup('T1', SHORT)).toBe('none');
  });

  test('one the browser tells of while its opener is still being asked for is one tab', async () => {
    const { play, told } = await site();
    const named = Promise.withResolvers<void>();
    const session = {
      send: () => named.promise.then(() => ({ targetInfo: { targetId: 'A' } })),
      detach: () => Promise.resolve(),
    };
    await play('click T1; open A in T1');
    await told('A', { createCDPSession: async () => session });
    await told('B', {}, 'A');
    await play('open B in A; file f in B');
    named.resolve();
    await play('T1 popup() = A; A popup() = B; B download() = f');
  });

  test('one still being asked which tab it is keeps its place, where the browser tells of none', async () => {
    const { play, told } = await site();
    const named = Promise.withResolvers<void>();
    const session = {
      send: () => named.promise.then(() => ({ targetInfo: { targetId: 'A' } })),
      detach: () => Promise.resolve(),
    };
    await play('click T1');
    await told('A', { createCDPSession: async () => session });
    await play('told B; ask T1');
    named.resolve();
    await play('got A; T1 popup() = B');
    const late = Promise.withResolvers<void>();
    await told('C', {
      createCDPSession: () => late.promise.then(() => Promise.reject(new Error('Target closed'))),
    });
    await play('gone C');
    late.resolve();
    await play('T1 popup() = none');
  });

  test('a stopped run is handed no tab, a ready one included', async () => {
    const { play, popup } = await site();
    await play('click T1; open A in T1; told A');
    expect(await popup('T1', LONG, AbortSignal.abort(new Error('stopped')))).toContain('stopped');
    await play('T1 popup() = A');
  });

  test('a page that names no tab answers by when it was told', async () => {
    const { play, told } = await site();
    await play('click T1');
    for (const name of ['A', 'B']) {
      await told(name, { createCDPSession: () => Promise.reject(new Error('not allowed')) });
    }
    await play('T1 popup() = A; T1 popup() = B');
  });
});

test('unit · a file made by script is read in a tab of its own origin, before the run took it too', async () => {
  const url = 'blob:https://pay.test/5f0c';
  const { browser, play, told } = await site();
  await play('click T1; open A in T1');
  // It begins while the library has not told of the tab yet: only `A` can read it.
  await browser.emitDownload({ url, filename: 'receipt', body: '', frameId: 'A' });
  const asked: string[] = [];
  await told('A', {
    frames: () => [],
    url: () => (asked.length === 0 ? 'https://pay.test/' : `${HOME}A`),
    evaluate: (expression) => Promise.resolve(void asked.push(expression)).then(() => btoa('made')),
  });
  expect(asked.join()).toContain(url);
  await play('T1 popup() = A; T1 download() = none; A download() = receipt');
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
  const first = { on: () => undefined, frames: () => [] } as unknown as CdpPageLike;

  test('a refused focus lets its session go, and is asked for again by the next verb', async () => {
    let refuse = true;
    const { like, calls } = page(() =>
      refuse ? Promise.reject(new Error('Target closed')) : Promise.resolve({}),
    );
    const tabs = tabBook(first);
    await tabs.toFront(like);
    refuse = false;
    await tabs.toFront(like);
    await tabs.toFront(like);
    expect(calls).toEqual(['Page.bringToFront', 'detach', 'Page.bringToFront', 'detach']);
  });

  test('one that only the library tells of is in front too', async () => {
    const heard: ((payload: unknown) => void)[] = [];
    const opener = page(() => Promise.resolve({}));
    const tabs = tabBook({
      ...first,
      ...opener.like,
      on: (_event, handler) => heard.push(handler),
    });
    const popup = { goto: () => undefined, on: () => undefined, frames: () => [] };
    await tabs.toFront(opener.like);
    opener.calls.length = 0;
    for (const handler of heard) handler(popup);
    await tabs.toFront(opener.like);
    expect(opener.calls).toEqual(['Page.bringToFront', 'detach']);
  });

  test('a tab the site opens while one is brought forward is not forgotten', async () => {
    const tabs = tabBook(first);
    const { like, calls } = page(() => {
      if (calls.length === 1) tabs.opened('T2', 'T1');
      return Promise.resolve({});
    });
    await tabs.toFront(like);
    await tabs.toFront(like);
    expect(calls).toEqual(['Page.bringToFront', 'detach', 'Page.bringToFront', 'detach']);
  });
});

test('unit · the closed are remembered for what follows them by moments, and not for good', () => {
  const tabs = tabBook({ on: () => undefined, frames: () => [] } as unknown as CdpPageLike);
  const root = tabs.tabOf('T1');
  const names = Array.from({ length: MAX_CLOSED_TABS + 1 }, (_, at) => `T${String(at + 2)}`);
  for (const name of names) {
    tabs.opened(name, 'T1');
    tabs.closed(name);
  }
  expect(names.filter((name) => tabs.tabOf(name) === root)).toEqual(['T2']);
});
