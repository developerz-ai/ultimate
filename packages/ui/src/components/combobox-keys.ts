// What a Combobox's field does on a key, over accessors and setters it is handed, so the whole
// controller runs in a test with no DOM. Its text is FREE: Enter picks only a row the reader moved
// to, and otherwise submits what was typed. Focus never leaves the field; the active row is
// `aria-activedescendant`. (`searchable-select-keys.ts` is the closed list, where Enter picks.)

import { isComposingKey } from '../composing-key';

export interface ComboboxKeysState {
  /** How many suggestions show. */
  count(): number;
  /** Whether the list is showing: asked open, and at least one suggestion in it. */
  open(): boolean;
  /** The active row, `-1` for none. */
  active(): number;
  setOpen(open: boolean): void;
  setActive(index: number): void;
  pick(index: number): void;
}

/** The slice of a `KeyboardEvent` the controller reads — a test builds one as a literal. */
export interface ComboboxKey {
  readonly key: string;
  readonly altKey?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  preventDefault(): void;
}

export interface ComboboxKeys {
  onKeyDown(event: ComboboxKey): void;
  /** A click in the field: the list opens with no row active. */
  open(): void;
  /** Blur, Tab, Escape and a pick: the list closes and the text stays as it is. */
  close(): void;
}

export function comboboxKeys(state: ComboboxKeysState): ComboboxKeys {
  const close = (): void => {
    state.setOpen(false);
    state.setActive(-1);
  };

  const onArrow = (step: 1 | -1, alt: boolean): void => {
    if (alt) {
      if (step === 1) state.setOpen(true);
      else close();
      return;
    }
    const count = state.count();
    const from = state.open() ? state.active() : -1;
    state.setOpen(true);
    // Nothing active: down starts at the first row, up at the last. Both wrap.
    if (from < 0) state.setActive(step === 1 ? 0 : count - 1);
    else state.setActive((from + step + count) % count);
  };

  return {
    open: () => state.setOpen(true),
    close,
    onKeyDown(event) {
      // An IME is mid-word: its Enter and its arrows are the composition's.
      if (isComposingKey(event)) return;
      const { key } = event;
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault();
        onArrow(key === 'ArrowDown' ? 1 : -1, event.altKey === true);
        return;
      }
      if (!state.open()) return;
      if (key === 'Enter' && state.active() >= 0) {
        event.preventDefault();
        state.pick(state.active());
      } else if (key === 'Escape') {
        // Cancelled, so the press is the list's alone and never also the dialog's around it.
        event.preventDefault();
        close();
      } else if (key === 'Enter' || key === 'Tab') close();
    },
  };
}
