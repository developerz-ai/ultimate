// `/_x/refresh.js` executed against a stub window, not read: when a tab refreshes, when it asks
// first, when it waits, and how it behaves while nobody answers. Chrome proves the same on a real
// `x dev` in `dev-refresh.e2e.test.ts`; the clock and the failures are this file's.

import { describe, expect, test } from 'bun:test';
import { REFRESH_BEAT_MS, REFRESH_EVENTS_PATH, REFRESH_SCRIPT_PATH } from './dev-refresh-script';
import { field, Home, settled, tab } from './dev-refresh-tab-fixture';
import { REFRESH_MESSAGES } from './messages-refresh';

describe('a page from another generation', () => {
  test('refreshes once its own page answers', async () => {
    const at = tab();
    expect(at.stream().url).toBe(REFRESH_EVENTS_PATH);
    at.stream().page('boot.1');
    await settled();
    expect(at.asked).toEqual([]);
    at.stream().page('boot.2');
    await settled();
    expect(at.asked).toEqual(['http://localhost:3000/posts']);
    expect(at.reloads()).toBe(1);
  });

  test('waits while the build is red, and refreshes when it is green', async () => {
    const at = tab();
    at.stream().page('boot.2', false);
    await settled();
    expect(at.reloads()).toBe(0);
    at.stream().page('boot.3', true);
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('is not refreshed into a red build that came while its page was being asked for', async () => {
    const at = tab();
    at.stream().page('boot.2');
    at.stream().page('boot.3', false);
    await settled();
    expect(at.asked).toHaveLength(1);
    expect(at.reloads()).toBe(0);
    at.stream().page('boot.4');
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('a browser that keeps no site data is refreshed all the same', async () => {
    const at = tab({ storage: 'blocked' });
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('that came back from a cache is not refreshed again for the same generation', async () => {
    const first = tab();
    first.stream().page('boot.2');
    await settled();
    expect(first.reloads()).toBe(1);
    const again = tab({ kept: first.kept });
    again.stream().page('boot.2');
    await settled();
    expect(again.reloads()).toBe(0);
    again.stream().page('boot.3');
    await settled();
    expect(again.reloads()).toBe(1);
  });
});

describe('a page the save broke', () => {
  const broken = (html: string) => () =>
    Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve(html) });

  test('stays, says the status, and refreshes after the repair', async () => {
    let answer = broken('<h1>X_INTERNAL</h1>');
    const at = tab({ answer: () => answer() });
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(0);
    expect(at.body[0]?.children[0]?.textContent).toContain('answers 500');

    answer = () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('') });
    at.stream().page('boot.3');
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('is shown when it can refresh itself: a page whose own status is not 200', async () => {
    const at = tab({ answer: broken(`<script defer src="${REFRESH_SCRIPT_PATH}"></script>`) });
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('says nothing of a build that a newer one has replaced', async () => {
    const first = Promise.withResolvers<Awaited<ReturnType<ReturnType<typeof broken>>>>();
    const answers = [first.promise, new Promise<never>(() => undefined)];
    const at = tab({ answer: () => answers.shift() ?? expect.unreachable('a third question') });
    at.stream().page('boot.2');
    at.stream().page('boot.3');
    first.resolve(await broken('<h1>X_INTERNAL</h1>')());
    await settled();
    expect(at.asked).toHaveLength(2);
    expect(at.body).toEqual([]);
  });

  test('a server that went away before it answered is asked again', async () => {
    let up = false;
    const at = tab({
      answer: () =>
        up
          ? Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('') })
          : Promise.reject(new TypeError('Failed to fetch')),
    });
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(0);
    up = true;
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('a question that got no answer is asked again at the next beat, while it still stands', async () => {
    const answers = ['lost', 'lost', 'page'];
    const at = tab({
      answer: () =>
        answers.shift() === 'page'
          ? Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('') })
          : Promise.reject(new TypeError('Failed to fetch')),
    });
    at.stream().page('boot.2');
    for (const asked of [1, 2]) {
      await settled();
      expect([at.asked.length, at.reloads()]).toEqual([asked, 0]);
      at.stream().fire('beat');
    }
    await settled();
    expect([at.asked.length, at.reloads()]).toEqual([3, 1]);

    const red = tab({ answer: () => Promise.reject(new TypeError('Failed to fetch')) });
    red.stream().page('boot.2');
    await settled();
    red.stream().page('boot.3', false);
    red.stream().fire('beat');
    await settled();
    expect(red.asked).toHaveLength(1);
  });
});

describe('typed text', () => {
  test('waits for a click', async () => {
    const at = tab();
    at.type(field('half a sentence'));
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(0);
    expect(at.asked).toEqual([]);
    const [bar] = at.body;
    expect(bar?.children[0]?.textContent).toBe(REFRESH_MESSAGES['cli.dev.refresh.typed']);
    bar?.children[1]?.click();
    expect(at.reloads()).toBe(1);
  });

  test('the click does not go to a red build, and does once it is green again', async () => {
    const at = tab();
    at.type(field('half a sentence'));
    at.stream().page('boot.2');
    await settled();
    const button = at.body[0]?.children[1] ?? expect.unreachable('no bar');
    at.stream().page('boot.3', false);
    button.click();
    expect([button.disabled, at.reloads()]).toEqual([true, 0]);
    at.stream().page('boot.4');
    await settled();
    button.click();
    expect([button.disabled, at.reloads()]).toEqual([false, 1]);
  });

  test('typed while the page was being asked for counts too', async () => {
    const at = tab();
    at.stream().page('boot.2');
    at.type(field('fast'));
    await settled();
    expect(at.reloads()).toBe(0);
    expect(at.body).toHaveLength(1);
  });

  test('a prefilled field that was emptied is an edit: a refresh would bring the old text back', async () => {
    // By the document, by a script, and in an element that has no value of its own.
    for (const [held, emptied] of [
      [field('as served', 'as served'), { value: '' }],
      [field('by a script'), { value: '' }],
      [{ isContentEditable: true, innerHTML: 'as served', isConnected: true }, { innerHTML: '' }],
    ] as const) {
      const at = tab();
      at.type(held, { inputType: 'deleteContentBackward' }, emptied);
      at.stream().page('boot.2');
      await settled();
      expect(at.reloads()).toBe(0);
      expect(at.body).toHaveLength(1);
    }
    // Neither event before the key was heard: the served text is the one to compare with.
    const late = tab();
    late.type(field('', 'as served'));
    late.stream().page('boot.2');
    await settled();
    expect(late.reloads()).toBe(0);
  });

  test('a field taken out of the page and put back keeps what was typed in it', async () => {
    const at = tab();
    const draft = field('half a sentence');
    at.type(draft);
    draft.isConnected = false;
    at.type(field(''));
    draft.isConnected = true;
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(0);
  });

  test('the bar is in the open dialog, and leaves it when that closes or goes', async () => {
    const at = tab();
    const [first, second] = [new Home(), new Home()];
    at.dialogs.push(first);
    at.type(field('half a sentence'));
    at.stream().page('boot.2');
    await settled();
    expect([first.nodes.length, at.body.length]).toEqual([1, 0]);
    at.dialogs.length = 0;
    at.shown.fire('close');
    expect([first.nodes.length, at.body.length]).toEqual([0, 1]);
    // Two opened over it, the last of them alone in reach, and both taken out of the page: no event
    // says any of it.
    at.dialogs.push(first, second);
    at.pass(REFRESH_BEAT_MS);
    expect([first.nodes.length, second.nodes.length, at.body.length]).toEqual([0, 1, 0]);
    at.dialogs.length = 0;
    at.pass(REFRESH_BEAT_MS);
    expect([second.nodes.length, at.body.length]).toEqual([0, 1]);
    at.body[0]?.children[1]?.click();
    expect(at.reloads()).toBe(1);
  });

  test('sent, cleared, put back, gone from the page, or set by a script: nothing to lose', async () => {
    const at = tab();
    at.type(field(''));
    at.type(field('as served', 'as served'));
    at.type(field('by a script'), {}, { value: 'by a script' });
    at.type({ ...field('removed'), isConnected: false });
    at.type(field('by a script'), { isTrusted: false });
    at.type(field('a ticked box'), { inputType: undefined });
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('an editable element is read by its markup: bold leaves the text as it was', async () => {
    const element = (innerHTML: string, textContent = innerHTML) => ({
      isContentEditable: true,
      innerHTML,
      textContent,
      isConnected: true,
    });
    for (const [inputType, before, after, reloads] of [
      ['insertText', element(''), element('a draft'), 0],
      ['formatBold', element('a draft'), element('<b>a draft</b>', 'a draft'), 0],
      // The line break a browser leaves where everything typed was taken out again.
      ['deleteContentBackward', element(''), element('<br>', ''), 1],
    ] as const) {
      const at = tab();
      at.type(before, { inputType }, after);
      at.stream().page('boot.2');
      await settled();
      expect([inputType, at.reloads()]).toEqual([inputType, reloads]);
    }
  });
});

describe('the stream', () => {
  test('a server that is gone is asked twice a second for a minute, then every five', () => {
    const at = tab();
    const fail = (): void => {
      const stream = at.stream();
      stream.onerror();
      expect(stream.closed).toBe(true);
    };
    fail();
    for (let tries = 0; tries < 118; tries += 1) {
      at.pass(500);
      fail();
    }
    expect(at.streams).toHaveLength(119);
    at.pass(500);
    fail();
    at.pass(4_500);
    expect(at.streams).toHaveLength(120);
    at.pass(500);
    expect(at.streams).toHaveLength(121);
  });

  test('a stream nobody closed and nobody speaks on is opened again: a laptop woke up', () => {
    const at = tab();
    at.stream().page('boot.1');
    at.pass(REFRESH_BEAT_MS);
    at.stream().fire('beat');
    expect(at.streams).toHaveLength(1);
    at.sleep(3_600_000);
    at.pass(REFRESH_BEAT_MS);
    expect(at.streams).toHaveLength(2);
    expect(at.streams[0]?.closed).toBe(true);
  });

  test('a tab hidden with its stream keeps it, and is refreshed before it is looked at', async () => {
    const at = tab();
    at.document.hidden = true;
    at.shown.fire('visibilitychange');
    expect(at.stream().closed).toBe(false);
    // A restart is lived through as in a visible one.
    at.stream().onerror();
    at.pass(500);
    expect(at.streams).toHaveLength(2);
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('a hidden tab stops asking for a server that is gone, until it is shown', () => {
    const at = tab();
    at.document.hidden = true;
    for (let tries = 0; tries < 120; tries += 1) {
      at.stream().onerror();
      at.pass(500);
    }
    const asked = at.streams.length;
    at.pass(3_600_000);
    expect(at.streams).toHaveLength(asked);
    at.document.hidden = false;
    at.shown.fire('visibilitychange');
    expect(at.streams).toHaveLength(asked + 1);
  });

  test('a hidden tab holds none until it is shown', () => {
    const at = tab({ hidden: true });
    at.pass(60_000);
    expect(at.streams).toEqual([]);
    at.document.hidden = false;
    at.shown.fire('visibilitychange');
    expect(at.streams).toHaveLength(1);
  });

  test('a tab told to rest gives its connection back; a visible one asks again later', () => {
    const at = tab();
    at.stream().fire('rest');
    expect(at.stream().closed).toBe(true);
    at.pass(2_500);
    expect(at.streams).toHaveLength(1);
    at.pass(500);
    expect(at.streams).toHaveLength(2);

    at.document.hidden = true;
    at.stream().fire('rest');
    at.pass(60_000);
    expect(at.streams).toHaveLength(2);
    at.document.hidden = false;
    at.shown.fire('visibilitychange');
    expect(at.streams).toHaveLength(3);
  });

  test('a page that was left closes it, and one brought back by the Back button opens it', () => {
    const at = tab();
    at.window.fire('pagehide');
    expect(at.stream().closed).toBe(true);
    at.window.fire('pageshow', { persisted: false });
    expect(at.streams).toHaveLength(1);
    at.window.fire('pageshow', { persisted: true });
    expect(at.streams).toHaveLength(2);
  });
});
