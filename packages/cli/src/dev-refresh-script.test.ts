// `/_x/refresh.js` executed against a stub window, not read: when a tab refreshes, when it asks
// first, when it waits, and how it behaves while nobody answers. Chrome proves the same on a real
// `x dev` in `dev-refresh.e2e.test.ts`; the clock and the failures are this file's.

import { describe, expect, test } from 'bun:test';
import { REFRESH_BEAT_MS, REFRESH_EVENTS_PATH } from './dev-refresh-script';
import { field, Home, settled, tab } from './dev-refresh-tab-fixture';
import { REFRESH_MESSAGES } from './messages-refresh';

describe('a page from another generation', () => {
  test('refreshes, and never asks its own page first: a GET may use up a token', async () => {
    const at = tab();
    expect(at.stream().url).toBe(REFRESH_EVENTS_PATH);
    at.stream().page('boot.1');
    await settled();
    expect(at.reloads()).toBe(0);
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(1);
    expect(at.asked).toEqual([]);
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

describe('typed text', () => {
  test('waits for a click', async () => {
    const at = tab();
    at.type(field('half a sentence'));
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(0);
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

  test('the button is off while the stream is down, and on again with the next green verdict', async () => {
    const at = tab();
    at.type(field('half a sentence'));
    at.stream().page('boot.2');
    await settled();
    const button = at.body[0]?.children[1] ?? expect.unreachable('no bar');
    const off = (): void => {
      expect(button.disabled).toBe(true);
      button.click();
      expect(at.reloads()).toBe(0);
    };
    // A restart, whose fresh process may be red.
    at.stream().onerror();
    off();
    at.pass(500);
    off();
    at.stream().page('boot.3', false);
    off();
    at.stream().page('boot.4');
    expect(button.disabled).toBe(false);
    // Its place went to a newer tab, so nothing tells it of a red build.
    at.stream().fire('rest');
    off();
    at.window.fire('focus');
    at.stream().page('boot.4');
    button.click();
    expect(at.reloads()).toBe(1);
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

  test('a field in a closed shadow root cannot be read, so an edit in it is typed text', async () => {
    const at = tab();
    // All the page is told of: the element that holds the root, which has no value.
    at.type({ isConnected: true }, {}, {});
    at.stream().page('boot.2');
    await settled();
    expect([at.reloads(), at.body.length]).toEqual([0, 1]);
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

  test('a tab told to rest gives its connection back, and asks for it once it is looked at', () => {
    const at = tab();
    at.stream().fire('rest');
    expect(at.stream().closed).toBe(true);
    // Visible all the while, beside three others: asking by the clock, the four took turns for good.
    at.pass(3_600_000);
    expect(at.streams).toHaveLength(1);
    at.window.fire('focus');
    expect(at.streams).toHaveLength(2);
    // One that has its stream opens no other.
    at.window.fire('focus');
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
