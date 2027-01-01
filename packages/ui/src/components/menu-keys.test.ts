// The keyboard of an open menu, asked of the pure rule and then of the handler both `Menu` modes
// share: a typed character moves to the next item starting with it, Space presses a link, Tab
// closes, and a character typed with a modifier is the browser's shortcut, never a move.

import { afterEach, describe, expect, test } from 'bun:test';
import { FakeElement, type InstalledDom, installFakeDom } from '../fake-dom-fixture';
import { menuKeys, typeaheadIndex } from './menu-keys';
import { TYPEAHEAD_MS } from './typed-word';

const LABELS = ['Edit', 'Duplicate', 'Éxport', 'Delete', 'Save as…'];

describe('typeaheadIndex', () => {
  test('one character moves to the next item starting with it, wrapping', () => {
    expect(typeaheadIndex(LABELS, 0, 'd')).toBe(1);
    expect(typeaheadIndex(LABELS, 1, 'd')).toBe(3);
    expect(typeaheadIndex(LABELS, 3, 'd')).toBe(1);
  });

  test('the same character again walks its matches; a longer word stays while it still fits', () => {
    expect(typeaheadIndex(LABELS, 1, 'dd')).toBe(3);
    expect(typeaheadIndex(LABELS, 1, 'du')).toBe(1);
    expect(typeaheadIndex(LABELS, 1, 'de')).toBe(3);
    expect(typeaheadIndex(LABELS, 0, 'save a')).toBe(4);
  });

  test('case and accents are ignored, the way the Combobox filter ignores them', () => {
    expect(typeaheadIndex(LABELS, 0, 'E')).toBe(2);
    expect(typeaheadIndex(LABELS, 2, 'e')).toBe(0);
  });

  test('no match, nothing typed and an empty menu are all "stay"', () => {
    expect(typeaheadIndex(LABELS, 0, 'z')).toBe(-1);
    expect(typeaheadIndex(LABELS, 0, '')).toBe(-1);
    expect(typeaheadIndex([], -1, 'e')).toBe(-1);
  });
});

describe('menuKeys', () => {
  let dom: InstalledDom | undefined;
  afterEach(() => dom?.restore());

  interface Press {
    readonly timeStamp?: number;
    readonly ctrlKey?: boolean;
  }

  const open = (tags: readonly string[] = ['button', 'button', 'button']) => {
    const names = ['Edit', 'Duplicate', 'Delete'];
    const items = tags.map((tag, index) =>
      Object.assign(new FakeElement(tag, { role: 'menuitem', tabindex: '-1', href: '#' }), {
        lastChild: { textContent: names[index] },
        clicks: 0,
        click(this: { clicks: number }): void {
          this.clicks += 1;
        },
      }),
    );
    const list = new FakeElement('div', { role: 'menu' }).append(...items);
    dom = installFakeDom(list);
    items[0]?.focus();
    let closed = 0;
    const onKeyDown = menuKeys({
      list: () => list as never,
      dir: 'ltr',
      close: () => {
        closed += 1;
      },
    });
    const press = (key: string, extra: Press = {}): { defaultPrevented: boolean } => {
      const event = {
        key,
        timeStamp: 0,
        defaultPrevented: false,
        preventDefault(): void {
          this.defaultPrevented = true;
        },
        ...extra,
      };
      onKeyDown(event as never);
      return event;
    };
    const at = (): number => items.indexOf(dom?.document.activeElement as never);
    return { items, press, at, closed: () => closed };
  };

  test('typing moves focus and the tab stop together, and the page never sees the character', () => {
    const menu = open();
    expect(menu.press('d').defaultPrevented).toBe(true);
    expect(menu.at()).toBe(1);
    expect(menu.items.map((item) => item.tabIndex)).toEqual([-1, 0, -1]);
  });

  test('characters inside the window make a word; after it, a new one', () => {
    const word = open();
    word.press('d', { timeStamp: 1000 });
    word.press('e', { timeStamp: 1000 + TYPEAHEAD_MS });
    expect(word.at()).toBe(2);
    dom?.restore();

    const apart = open();
    apart.press('d', { timeStamp: 1000 });
    apart.press('e', { timeStamp: 1001 + TYPEAHEAD_MS });
    expect(apart.at()).toBe(0);
  });

  test('a character with a modifier is a shortcut: not prevented, nothing moves', () => {
    const menu = open();
    expect(menu.press('d', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(menu.at()).toBe(0);
  });

  test('Space presses a link; on a button it is left to the platform; mid-word it is a character', () => {
    const links = open(['a', 'a', 'a']);
    expect(links.press(' ').defaultPrevented).toBe(true);
    expect(links.items.map((item) => item.clicks)).toEqual([1, 0, 0]);
    links.press('d', { timeStamp: 10 });
    links.press(' ', { timeStamp: 20 });
    expect(links.items.map((item) => item.clicks)).toEqual([1, 0, 0]);
    dom?.restore();

    const buttons = open();
    expect(buttons.press(' ').defaultPrevented).toBe(false);
    expect(buttons.items.map((item) => item.clicks)).toEqual([0, 0, 0]);
  });

  test('an arrow, Home or End ends the word: Space after it presses the item it is on', () => {
    for (const [key, on] of [
      ['ArrowUp', 0],
      ['Home', 0],
      ['End', 2],
    ] as const) {
      const links = open(['a', 'a', 'a']);
      links.press('d', { timeStamp: 10 });
      links.press(key, { timeStamp: 13 });
      links.press(' ', { timeStamp: 14 });
      expect(links.items.map((item) => item.clicks)).toEqual(
        [0, 1, 2].map((i) => Number(i === on)),
      );
      dom?.restore();
      // On a button the press is the platform's, and was prevented as a character.
      const buttons = open();
      buttons.press('d', { timeStamp: 10 });
      buttons.press(key, { timeStamp: 11 });
      expect(buttons.press(' ', { timeStamp: 12 }).defaultPrevented).toBe(false);
      dom?.restore();
    }
  });

  test('Shift ends no word: a capital in it is typed with one', () => {
    const buttons = open();
    buttons.press('d', { timeStamp: 10 });
    buttons.press('Shift', { timeStamp: 11 });
    expect(buttons.press(' ', { timeStamp: 12 }).defaultPrevented).toBe(true);
  });

  test('Tab closes and is not prevented; arrows still rove', () => {
    const menu = open();
    expect(menu.press('ArrowDown').defaultPrevented).toBe(true);
    expect([menu.at(), menu.closed()]).toEqual([1, 0]);
    expect(menu.press('Tab').defaultPrevented).toBe(false);
    expect(menu.closed()).toBe(1);
  });
});
