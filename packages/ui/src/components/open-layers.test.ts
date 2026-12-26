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

  test('a popover the browser holds open in the layer closes first; beside it, it does not count', () => {
    const native = new FakeElement('div');
    const root = new FakeElement('div').append(native);
    const asked: string[] = [];
    let shown: FakeElement[] = [native];
    Object.assign(dom.document, {
      querySelectorAll: (selector: string) => {
        asked.push(selector);
        return selector.includes(':popover-open') ? shown : [];
      },
    });
    open('popover', root);
    expect(pressEscape()).toBe(false);
    expect(closed).toEqual([]);
    // Forgiving, or a browser without one of the pseudo-classes throws on every Escape.
    expect(asked.every((selector) => /^:is\(.+\)$/.test(selector))).toBe(true);
    shown = [new FakeElement('div')];
    expect(pressEscape()).toBe(true);
    expect(closed).toEqual(['popover']);
  });

  test('a popover beside the layer closes first while the reader is in it, not one around both', () => {
    const button = new FakeElement('button');
    const native = new FakeElement('div').append(button);
    const root = new FakeElement('div');
    Object.assign(dom.document, {
      querySelectorAll: (selector: string) => (selector.includes(':popover-open') ? [native] : []),
    });
    open('popover', root);
    expect(pressEscape({ target: button })).toBe(false);
    expect(closed).toEqual([]);
    // The navigation of a phone is a popover, and what opens in it is the nearer one.
    native.append(root);
    expect(pressEscape({ target: button })).toBe(true);
    expect(closed).toEqual(['popover']);
  });

  /** Modals open on the page, as the browser answers for them. */
  const showing = (...modals: FakeElement[]): void => {
    Object.assign(dom.document, {
      querySelectorAll: (selector: string) => (selector.includes('dialog:modal') ? modals : []),
    });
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
