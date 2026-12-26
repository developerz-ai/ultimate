// One Escape, one layer: the innermost. Two listeners on one document both answered it, so a Menu
// open in a Popover took the Popover with it. The stack is asked here with no component; the two
// that share a page are in `overlays.test.ts`, the browser's own layers in the browser test.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeElement, type InstalledDom, installFakeDom, keydown } from '../fake-dom-fixture';
import { holdLayer, openLayer } from './open-layers';

describe('openLayer', () => {
  let dom: InstalledDom;
  let closed: string[];
  beforeEach(() => {
    dom = installFakeDom(new FakeElement('body'));
    closed = [];
  });
  afterEach(() => dom.restore());

  const open = (name: string, root?: unknown, by = openLayer): (() => void) =>
    by(
      () => root as Element | undefined,
      () => void closed.push(name),
    );
  const pressEscape = (extra: Record<string, unknown> = {}): boolean => {
    const event = Object.assign(keydown('Escape'), { target: null }, extra);
    dom.document.dispatch('keydown', event);
    return event.defaultPrevented;
  };

  test('Escape closes the last one opened, then the one beneath it', () => {
    const offOuter = open('outer');
    const offInner = open('inner');
    expect(pressEscape()).toBe(true);
    expect(closed).toEqual(['inner']);
    offInner();
    pressEscape();
    expect(closed).toEqual(['inner', 'outer']);
    offOuter();
    expect(pressEscape()).toBe(false);
    expect(closed).toEqual(['inner', 'outer']);
  });

  test('a layer that closes itself holds Escape for those beneath, and cancels nothing', () => {
    open('popover');
    const offDialog = holdLayer();
    // Not cancelled: a native `<dialog>` closes on the press only while nobody has.
    expect(pressEscape()).toBe(false);
    expect(closed).toEqual([]);
    offDialog();
    pressEscape();
    expect(closed).toEqual(['popover']);
  });

  test('the layer beneath may go first: the one on top is still on top', () => {
    const offOuter = open('outer');
    open('inner');
    offOuter();
    pressEscape();
    expect(closed).toEqual(['inner']);
  });

  test('a press somebody answered, another key, and an IME’s Escape close nothing', () => {
    open('popover');
    pressEscape({ defaultPrevented: true });
    pressEscape({ isComposing: true });
    pressEscape({ keyCode: 229 });
    dom.document.dispatch('keydown', keydown('Enter'));
    expect(closed).toEqual([]);
  });

  /** A native popover on the page, and the browser saying of it that it opens or closes. */
  let page: { shown: boolean }[] = [];
  let modals: FakeElement[] = [];
  const native = (popover: string) => {
    const element = Object.assign(new FakeElement('div'), { popover, shown: false });
    page.push(element);
    const say = (newState: 'open' | 'closed'): void => {
      dom.document.dispatch('beforetoggle', { target: element, newState });
      element.shown = newState === 'open';
    };
    return { element, say };
  };
  beforeEach(() => {
    page = [];
    modals = [];
    Object.assign(dom.document, {
      querySelectorAll: (selector: string) => {
        // Forgiving, or a browser without one of the pseudo-classes throws on every key.
        expect(selector).toMatch(/^:is\(.+\)$/);
        return selector.includes('dialog:modal') ? modals : page.filter((one) => one.shown);
      },
    });
  });

  test.each(['auto', 'hint'])(
    'a popover="%s" opened after the layer has the Escape first',
    (kind) => {
      const tip = native(kind);
      open('popover', new FakeElement('div'));
      tip.say('open');
      // Wherever the focus is: not cancelled, the browser closes the popover on the press.
      expect(pressEscape()).toBe(false);
      expect(closed).toEqual([]);
      tip.say('closed');
      expect(pressEscape()).toBe(true);
      // Opened again, it is on top again; taken off the page, which says nothing, it is not.
      tip.say('open');
      expect(pressEscape()).toBe(false);
      tip.element.shown = false;
      expect(pressEscape()).toBe(true);
      expect(closed).toEqual(['popover', 'popover']);
    },
  );

  test('one that was open before has it while the reader is in it, unless the layer is in it too', () => {
    const root = new FakeElement('div');
    const button = new FakeElement('button');
    const before = native('auto');
    before.element.append(button);
    before.say('open');
    open('popover', root);
    expect(pressEscape({ target: button })).toBe(false);
    expect(closed).toEqual([]);
    expect(pressEscape()).toBe(true);
    // The navigation of a phone, and a menu opened in it: opened again around it, it is no nearer.
    before.element.append(root);
    before.say('open');
    expect(pressEscape({ target: button })).toBe(true);
    expect(closed).toEqual(['popover', 'popover']);
  });

  test('one that no Escape closes never has it, though the reader is in it', () => {
    open('popover', new FakeElement('div'));
    const pinned = native('manual');
    pinned.say('open');
    expect(pressEscape({ target: pinned.element })).toBe(true);
    expect(closed).toEqual(['popover']);
  });

  test('a layer opened over a native popover closes before it, and the one beneath after it', () => {
    const tip = native('auto');
    const offPopover = open('popover');
    tip.say('open');
    const offMenu = open('menu');
    expect(pressEscape()).toBe(true);
    offMenu();
    expect(pressEscape()).toBe(false);
    expect(closed).toEqual(['menu']);
    // What the browser did on that press.
    tip.say('closed');
    expect(pressEscape()).toBe(true);
    offPopover();
    expect(closed).toEqual(['menu', 'popover']);
  });

  test('fifty native popovers opened and taken off the page leave a long-lived layer nothing to ask', () => {
    let asked = 0;
    open('popover', new FakeElement('div'));
    for (let time = 0; time < 50; time += 1) {
      const gone = native('auto');
      const ask = (): boolean => {
        asked += 1;
        return false;
      };
      Object.assign(gone.element, { matches: ask, contains: ask });
      gone.say('open');
      page = [];
    }
    const kept = native('auto');
    kept.say('open');
    expect(pressEscape()).toBe(false);
    expect(asked).toBe(0);
  });

  /** Modals open on the page, as the browser answers for them. */
  const showing = (...open: FakeElement[]): void => {
    modals = open;
  };

  test('a layer in no modal is under every open one, also one open before it and opened again', () => {
    const inside = new FakeElement('dialog');
    const beside = new FakeElement('dialog');
    showing(beside);
    open('popover', new FakeElement('div').append(inside));
    for (const over of [beside, inside]) {
      showing(over);
      // Not cancelled: the browser closes the dialog on the press only while nobody has.
      expect(pressEscape()).toBe(false);
      showing();
    }
    expect(closed).toEqual([]);
    expect(pressEscape()).toBe(true);
    expect(closed).toEqual(['popover']);
  });

  test('a layer in a modal is under one opened inside that, or the one the key is pressed in', () => {
    const root = new FakeElement('div');
    const nested = new FakeElement('dialog');
    const around = new FakeElement('dialog').append(root, nested);
    const button = new FakeElement('button');
    const beside = new FakeElement('dialog').append(button);
    open('popover', root);
    showing(around, nested);
    expect(pressEscape({ target: null })).toBe(false);
    showing(around, beside);
    expect(pressEscape({ target: button })).toBe(false);
    expect(closed).toEqual([]);
    // Nobody is in it: it is the dialog this one was opened from.
    expect(pressEscape({ target: null })).toBe(true);
    expect(closed).toEqual(['popover']);
  });

  test('a popover opened beneath the dialog the reader is in does not take the key from the one there', () => {
    const inner = new FakeElement('div');
    const dialog = new FakeElement('dialog').append(inner);
    showing(dialog);
    holdLayer();
    open('in the dialog', inner);
    open('beneath it', new FakeElement('div'));
    expect(pressEscape({ target: inner })).toBe(true);
    expect(closed).toEqual(['in the dialog']);
  });

  test('two dialogs side by side in a third: a menu in one is not under the other', () => {
    const menu = new FakeElement('div');
    const second = new FakeElement('dialog').append(menu);
    const first = new FakeElement('dialog');
    showing(new FakeElement('dialog').append(first, second), first, second);
    open('menu', menu);
    expect(pressEscape({ target: menu })).toBe(true);
    expect(pressEscape({ target: null })).toBe(true);
    expect(closed).toEqual(['menu', 'menu']);
    expect(pressEscape({ target: first })).toBe(false);
  });

  test('two dialogs side by side and nobody in either: the key is for the one drawn on top', () => {
    const popover = new FakeElement('div');
    const beneath = new FakeElement('dialog').append(popover);
    const above = new FakeElement('dialog');
    showing(above, beneath);
    open('popover', popover);
    let top = above;
    Object.assign(dom.document, { elementFromPoint: () => ({ closest: () => top }) });
    expect(pressEscape({ target: null })).toBe(false);
    expect(closed).toEqual([]);
    top = beneath;
    expect(pressEscape({ target: null })).toBe(true);
    expect(closed).toEqual(['popover']);
  });

  test('two islands, each with its own copy of this module, share one stack', async () => {
    const other = (await import(`${import.meta.dir}/open-layers.ts?second-island`)) as {
      openLayer: typeof openLayer;
    };
    expect(other.openLayer).not.toBe(openLayer);
    open('first island');
    const off = open('second island', undefined, other.openLayer);
    pressEscape();
    expect(closed).toEqual(['second island']);
    off();
    pressEscape();
    expect(closed).toEqual(['second island', 'first island']);
  });

  test('with no document it is a no-op', () => {
    dom.restore();
    expect(() => holdLayer()()).not.toThrow();
  });
});

// A component listening for Escape by itself, or opening a `<dialog>` by itself, is on no stack: the
// layer around it closes on the same press. `ConfirmDialog` has no effect to stand in one from, it
// opens with no script, so it is found by asking the browser (`modal-over.ts`).
test('no component listens to the document’s keys, or opens a modal, past the stack', async () => {
  const past: string[] = [];
  for (const name of new Bun.Glob('*.{ts,tsx}').scanSync(import.meta.dir)) {
    if (name.includes('.test.')) continue;
    const source = await Bun.file(`${import.meta.dir}/${name}`).text();
    if (/document\.addEventListener\(\s*'key|\.showModal\(\)/.test(source)) past.push(name);
  }
  expect(past.sort()).toEqual(['ConfirmDialog.tsx', 'modal-dialog.ts', 'open-layers.ts']);
});
