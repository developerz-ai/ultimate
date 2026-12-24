// What a key does in an open menu, for both `Menu` modes: arrows, Home and End rove, a printable
// character moves to the next item starting with it, Space presses a link, Tab closes. Focus is
// the platform's or the trap's to move in and to hand back; this only moves it between items.

import type { Direction } from '@ultimat3/i18n';
import { focusRoving, rovingTabindex } from '../a11y';
import { MENU_ITEM_SELECTOR } from '../roving';
import { normalizeQuery } from './combobox-filter';

/** Characters typed within this many ms of each other are one word. */
export const TYPEAHEAD_MS = 500;

/**
 * The item a typed word moves to, `-1` for none. One character — or the same one repeated — starts
 * AFTER the current item, so pressing it again walks its matches; a longer word starts at the
 * current item, so it stays there while it still fits.
 */
export function typeaheadIndex(labels: readonly string[], current: number, typed: string): number {
  const characters = [...normalizeQuery(typed)];
  const first = characters[0];
  if (first === undefined) return -1;
  const walking = characters.every((character) => character === first);
  const word = walking ? first : characters.join('');
  const from = walking ? current + 1 : Math.max(current, 0);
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

/** An item's label is its last node: the icon before it is decoration, never part of the name. */
const labelOf = (item: HTMLElement): string => item.lastChild?.textContent ?? '';

export function menuKeys(options: MenuKeysOptions): (event: KeyboardEvent) => void {
  // Disabled items are excluded from BOTH answers — the list arrows walk and the one item that
  // carries the tab stop — because `focus()` on a disabled button silently does nothing.
  const items = (): HTMLElement[] =>
    Array.from(options.list()?.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR) ?? []);
  const roving = rovingTabindex(items, { orientation: 'vertical', dir: options.dir });
  let typed = '';
  let typedAt = 0;

  return (event) => {
    if (event.key === 'Tab') {
      options.close();
      return;
    }
    if (event.timeStamp - typedAt > TYPEAHEAD_MS) typed = '';
    const character = [...event.key].length === 1;
    if (!character || event.ctrlKey || event.metaKey || event.altKey) {
      roving(event);
      return;
    }
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (event.key === ' ' && typed === '') {
      // A button's press is the platform's. A link has none for Space, and the page would scroll.
      if (all[at]?.tagName !== 'A') return;
      event.preventDefault();
      all[at]?.click();
      return;
    }
    event.preventDefault();
    typed += event.key;
    typedAt = event.timeStamp;
    const next = typeaheadIndex(all.map(labelOf), at, typed);
    if (next >= 0) focusRoving(all, next);
  };
}
