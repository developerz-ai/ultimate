// The tabs a site opens, on the browser's own session. Measured on Chrome 159: an `alert()` in such a
// tab's own document stopped it before the library had a page for it, so nothing could answer, and
// the opener hung with it. The tab's document now waits until its dialogs have somebody to answer.

import { describe, expect, test } from 'bun:test';
import type { CdpBrowserSessionLike } from './cdp-port';
import { watchSiteTabs } from './cdp-site-tabs';

interface Sent {
  readonly method: string;
  readonly params: Record<string, unknown> | undefined;
}

const browser = (refuse: readonly string[] = []) => {
  const listeners = new Map<string, (payload: unknown) => void>();
  const sent: Sent[] = [];
  const existing = { targetInfo: { targetId: 'OLD', type: 'page', openerId: 'X' } };
  const session: CdpBrowserSessionLike = {
    send: async (method, params) => {
      sent.push({ method, params });
      if (refuse.includes(method)) return Promise.reject(new Error(`'${method}' wasn't found`));
      // As Chrome does: the tabs already open are told inside the call that asks for them.
      if (method === 'Target.setDiscoverTargets') listeners.get('Target.targetCreated')?.(existing);
      return method === 'Target.attachToTarget' ? { sessionId: 'S1' } : {};
    },
    detach: () => Promise.resolve(),
    on: (event, handler) => void listeners.set(event, handler),
  };
  const emit = (event: string, payload: unknown): void => listeners.get(event)?.(payload);
  const opened = (info: Record<string, unknown> = {}): void =>
    emit('Target.targetCreated', {
      targetInfo: { targetId: 'T2', type: 'page', openerId: 'T1', ...info },
    });
  const says = (sessionId: string, message: unknown): void =>
    emit('Target.receivedMessageFromTarget', { sessionId, message });
  /** What was sent INTO the tab, unwrapped. */
  const told = (): unknown[] =>
    sent
      .filter(({ method }) => method === 'Target.sendMessageToTarget')
      .map(({ params }) => {
        const { method, params: inner } = JSON.parse(String(params?.['message']));
        return [method, inner];
      });
  return { session, emit, opened, says, told, sent };
};

const watch = () => {
  const heard: string[] = [];
  const moves: string[] = [];
  return {
    heard,
    moves,
    answer: (type: string, message: string, url: string) => {
      heard.push(`${type} ${message} ${url}`);
      return type === 'prompt'
        ? ({ answer: 'accept', promptText: 'Ada' } as const)
        : ({ answer: type === 'alert' ? 'accept' : 'dismiss' } as const);
    },
    tabs: {
      opened: (id: string, opener: string) => void moves.push(`${id} from ${opener}`),
      closed: (id: string) => void moves.push(`${id} closed`),
    },
  };
};

const opening = (type: string, message: string): string =>
  JSON.stringify({
    method: 'Page.javascriptDialogOpening',
    params: { type, message, url: 'https://a.test/' },
  });

describe('unit · the tabs a site opens', () => {
  test("a new tab's document waits until its dialogs are answered; others never wait", async () => {
    const chrome = browser();
    const tabs = await watchSiteTabs(chrome.session, watch());
    chrome.opened();
    expect(tabs.ready('T1')).toBeUndefined();
    expect(tabs.ready(undefined)).toBeUndefined();
    await tabs.ready('T2');
    expect(chrome.told()).toEqual([['Page.enable', {}]]);
    chrome.emit('Target.targetDestroyed', { targetId: 'T2' });
    expect(tabs.ready('T2')).toBeUndefined();
  });

  test('each dialog of the tab gets the session`s answer', async () => {
    const chrome = browser();
    const said = watch();
    const tabs = await watchSiteTabs(chrome.session, said);
    chrome.opened();
    await tabs.ready('T2');
    chrome.says('S1', opening('alert', 'open'));
    chrome.says('S1', opening('confirm', 'sure?'));
    chrome.says('S1', opening('prompt', 'name?'));
    expect(said.heard).toEqual(
      ['alert open', 'confirm sure?', 'prompt name?'].map((asked) => `${asked} https://a.test/`),
    );
    expect(chrome.told().slice(1)).toEqual([
      ['Page.handleJavaScriptDialog', { accept: true }],
      ['Page.handleJavaScriptDialog', { accept: false }],
      ['Page.handleJavaScriptDialog', { accept: true, promptText: 'Ada' }],
    ]);
  });

  test('a message that is no dialog, no JSON, or another session`s is left alone', async () => {
    const chrome = browser();
    const said = watch();
    const tabs = await watchSiteTabs(chrome.session, said);
    chrome.opened();
    await tabs.ready('T2');
    chrome.says('OTHER', opening('alert', 'x'));
    chrome.says('S1', '{');
    chrome.says('S1', JSON.stringify({ id: 1, result: {} }));
    chrome.emit('Target.detachedFromTarget', { sessionId: 'S1' });
    chrome.says('S1', opening('alert', 'x'));
    expect(said.heard).toEqual([]);
  });

  test('tells the book of a tab a page opened, and of its end, and of no other', async () => {
    const chrome = browser();
    const said = watch();
    await watchSiteTabs(chrome.session, said);
    // Already open when the session began, a worker, and a tab the run itself made.
    chrome.opened({ targetId: 'W', type: 'worker' });
    chrome.opened({ targetId: 'N', openerId: undefined });
    chrome.emit('Target.targetDestroyed', { targetId: 'N' });
    expect(said.moves).toEqual([]);
    chrome.opened();
    chrome.emit('Target.targetDestroyed', { targetId: 'T2' });
    expect(said.moves).toEqual(['T2 from T1', 'T2 closed']);
  });

  test('a browser that refuses the domain loses those answers and nothing else', async () => {
    for (const method of [
      'Target.setDiscoverTargets',
      'Target.attachToTarget',
      'Target.sendMessageToTarget',
    ]) {
      const chrome = browser([method]);
      const tabs = await watchSiteTabs(chrome.session, watch());
      chrome.opened();
      await tabs.ready('T2');
      chrome.says('S1', opening('alert', 'x'));
      await Bun.sleep(0);
      expect(chrome.sent.some((call) => call.method === method)).toBe(true);
    }
  });
});
