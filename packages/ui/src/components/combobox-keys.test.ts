// What a key does in a Combobox, whose text is free: the arrows open and walk the suggestions,
// Enter picks only a row the reader moved to, and everything else stays the text field's own.

import { describe, expect, test } from 'bun:test';
import { type ComboboxKey, comboboxKeys } from './combobox-keys';

const field = (rows = 3) => {
  const state = { open: false, active: -1, picked: [] as number[] };
  const keys = comboboxKeys({
    count: () => rows,
    open: () => state.open && rows > 0,
    active: () => (state.active < rows ? state.active : -1),
    setOpen: (open) => {
      state.open = open;
    },
    setActive: (index) => {
      state.active = index;
    },
    pick: (index) => {
      state.picked.push(index);
    },
  });
  const press = (key: string, extra: Partial<ComboboxKey> = {}): boolean => {
    let prevented = false;
    keys.onKeyDown({
      key,
      preventDefault: () => {
        prevented = true;
      },
      ...extra,
    });
    return prevented;
  };
  return { state, keys, press };
};

describe('comboboxKeys', () => {
  test('ArrowDown opens on the first row, ArrowUp on the last, and both wrap', () => {
    const down = field();
    expect(down.press('ArrowDown')).toBe(true);
    expect(down.state).toMatchObject({ open: true, active: 0 });
    down.press('ArrowUp');
    expect(down.state.active).toBe(2);
    down.press('ArrowDown');
    expect(down.state.active).toBe(0);

    const up = field();
    up.press('ArrowUp');
    expect(up.state).toMatchObject({ open: true, active: 2 });
  });

  test('Alt+ArrowDown opens and moves to nothing; Alt+ArrowUp closes', () => {
    const { state, press } = field();
    press('ArrowDown', { altKey: true });
    expect(state).toMatchObject({ open: true, active: -1 });
    press('ArrowUp', { altKey: true });
    expect(state.open).toBe(false);
  });

  test('Enter with no row active is the form’s submit: typed text is a legal answer', () => {
    const { state, press } = field();
    press('ArrowDown', { altKey: true });
    expect(press('Enter')).toBe(false);
    expect(state).toMatchObject({ open: false, picked: [] });
  });

  test('Enter on an active row picks it and never submits', () => {
    const { state, press } = field();
    press('ArrowDown');
    expect(press('Enter')).toBe(true);
    expect(state.picked).toEqual([0]);
  });

  test('Escape closes an open list and is this layer’s alone; closed, it is the dialog’s', () => {
    const { state, press } = field();
    press('ArrowDown');
    expect(press('Escape')).toBe(true);
    expect(state.open).toBe(false);
    expect(press('Escape')).toBe(false);
  });

  test('with nothing to suggest no list is showing, so Escape is not swallowed', () => {
    const { press } = field(0);
    press('ArrowDown');
    expect(press('Escape')).toBe(false);
  });

  test('Tab closes and moves on; Home and End move the caret', () => {
    const { state, press } = field();
    press('ArrowDown');
    expect([press('Home'), press('End')]).toEqual([false, false]);
    expect(press('Tab')).toBe(false);
    expect(state).toMatchObject({ open: false, picked: [] });
  });

  test('a key the IME owns is never a move or a pick', () => {
    const { state, press } = field();
    press('ArrowDown');
    expect(press('Enter', { isComposing: true })).toBe(false);
    expect(press('ArrowDown', { keyCode: 229 })).toBe(false);
    expect(state).toMatchObject({ active: 0, picked: [] });
  });
});
