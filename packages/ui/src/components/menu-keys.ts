// What a key does in an open menu, for both `Menu` modes: arrows, Home and End rove, a printable
// character moves to the next item starting with it, Space presses a link, Tab closes. Focus is
// the platform's or the trap's to move in and to hand back; this only moves it between items.

import type { Direction } from '@ultimat3/i18n';
import { focusRoving, rovingTabindex } from '../a11y';
import { MENU_ITEM_SELECTOR } from '../roving';
import { normalizeQuery } from './combobox-filter';
import { typeaheadStart, typedWord } from './typed-word';

/** The item a typed word moves to (`typeaheadStart`'s rule), `-1` for none. */
export function typeaheadIndex(labels: readonly string[], current: number, typed: string): number {
  const { word, walks } = typeaheadStart(normalizeQuery(typed));
  if (word === '') return -1;
  const from = walks ? current + 1 : Math.max(current, 0);
  for (let step = 0; step < labels.length; step += 1) {
    const index = (from + step) % labels.length;
    if (normalizeQuery(labels[index] ?? '').startsWith(word)) return index;
  }
  return -1;
}

export interface MenuKeysOptions {
  readonly list: () => HTMLElement | undefined;
  readonly dir: Direction;
  /** Tab's. Not prevented: focus goes back to the trigger, and the browser's Tab goes on from it. */
  readonly close: () => void;
}

const ROVES = /^(?:Arrow|Home$|End$)/;

/** An item's label is its last node: the icon before it is decoration, never part of the name. */
const labelOf = (item: HTMLElement): string => item.lastChild?.textContent ?? '';

export function menuKeys(options: MenuKeysOptions): (event: KeyboardEvent) => void {
  // Disabled items are excluded from BOTH answers — the list arrows walk and the one item that
  // carries the tab stop — because `focus()` on a disabled button silently does nothing.
  const items = (): HTMLElement[] =>
    Array.from(options.list()?.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR) ?? []);
  const roving = rovingTabindex(items, { orientation: 'vertical', dir: options.dir });
  const typing = typedWord();

  return (event) => {
    if (event.key === 'Tab') {
      options.close();
      return;
    }
    const character = [...event.key].length === 1;
    if (!character || event.ctrlKey || event.metaKey || event.altKey) {
      // Never any named key: Shift is one, in the middle of a word with a capital.
      if (ROVES.test(event.key)) typing.end();
      roving(event);
      return;
    }
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (event.key === ' ' && typing.at(event) === '') {
      // A button's press is the platform's. A link has none for Space, and the page would scroll.
      if (all[at]?.tagName !== 'A') return;
      event.preventDefault();
      all[at]?.click();
      return;
    }
    event.preventDefault();
    const next = typeaheadIndex(all.map(labelOf), at, typing.add(event));
    if (next >= 0) focusRoving(all, next);
  };
}
