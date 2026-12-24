// A text field with suggestions, whose value is whatever it says: free text, never a closed list
// (`SearchableSelect` is that one). Without script it is `<input list>` plus a `<datalist>`, a real
// combobox in every engine; mounted, the SAME input — its text, caret and focus untouched — gains
// a WAI-ARIA listbox. `onFilter` is the debounced query on top.

import type { JSX } from '@solidjs/web';
import { ariaBool, labelIds, useId } from '../a11y';
import { cx } from '../cx';
import { DEBOUNCE_DEFAULT_MS, debounce } from '../debounce';
import { UI_KEYS } from '../i18n-keys';
import { iconSearch } from '../icons/glyphs/search';
import { useUi } from '../theme/context';
import { solid } from '../theme/solid-adapter';
import styles from './Combobox.module.scss';
import type { ComboboxOption } from './combobox-filter';
import { filterOptions, nativeSuggestions } from './combobox-filter';
import { comboboxKeys } from './combobox-keys';
import { comboboxList } from './combobox-list';
import { Icon } from './Icon';
import { makeRoomForList } from './list-room';
import { thunk } from './thunk';
import type { Size } from './variants';

export interface ComboboxProps {
  options: readonly ComboboxOption[];
  /** The current text. Suggestions are the options that match it. */
  value?: string | undefined;
  /**
   * Fires `debounceMs` after typing stops, and immediately when a suggestion is picked. Left out,
   * the suggestions are still filtered to the text as it is typed.
   */
  onFilter?: ((query: string) => void) | undefined;
  /** Debounce window in ms. Read once, when the field mounts. */
  debounceMs?: number | undefined;
  /** Cap on rendered suggestions. */
  limit?: number | undefined;
  id?: string | undefined;
  name?: string | undefined;
  /** Already-translated placeholder. */
  placeholder?: string | undefined;
  size?: Size | undefined;
  required?: boolean | undefined;
  disabled?: boolean | undefined;
  class?: string | undefined;
  'aria-label'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
}

export function Combobox(props: ComboboxProps): JSX.Element {
  const ui = useUi();
  const rt = solid();
  const base = useId('combobox');
  const listId = `${base}-list`;
  const statusId = `${base}-status`;

  // Reads `props.onFilter` at call time, so a caller may swap the handler without rebuilding
  // the timer — and the timer is cancelled on cleanup rather than firing into a dead tree.
  const notify = debounce(
    (query: string) => props.onFilter?.(query),
    props.debounceMs ?? DEBOUNCE_DEFAULT_MS,
  );
  rt.onCleanup(() => notify.cancel());

  const [mounted, setMounted] = rt.createSignal(false, { ownedWrite: true });
  const [open, setOpen] = rt.createSignal(false);
  const [active, setActive] = rt.createSignal(-1, { ownedWrite: true });
  // What the field says: `value`, then what is typed over it. The input is bound to THIS and never
  // to `props.value`: Solid writes an input's `value` again whenever any attribute beside it
  // changes, so opening the list put the prop back over what had just been typed.
  const [text, setText] = rt.createSignal<string>(
    rt.untrack(() => props.value ?? ''),
    { ownedWrite: true },
  );
  let root: HTMLSpanElement | undefined;
  let input: HTMLInputElement | undefined;
  let list: HTMLDivElement | undefined;

  // One filter pass per change of text or options: the list, the status class and its count all
  // read it, and a plain function ran the O(n) pass once per read.
  const matches = rt.createMemo((): readonly ComboboxOption[] =>
    filterOptions(props.options, text(), props.limit),
  );
  // An open list with nothing in it is not showing: Escape there is the dialog's around it.
  const showing = (): boolean => open() && matches().length > 0;
  const activeRow = (): number => (showing() && active() < matches().length ? active() : -1);
  const rowId = (index: number): string => `${base}-row-${index}`;

  const pick = (index: number): void => {
    const option = matches()[index];
    if (option === undefined || input === undefined) return;
    input.value = option.value;
    // What the browser itself fires for a datalist pick: this field's handlers and a form
    // listening for changes hear one path, whichever list was used.
    for (const type of ['input', 'change']) {
      input.dispatchEvent(new Event(type, { bubbles: true }));
    }
    keys.close();
  };
  const keys = comboboxKeys({
    count: () => matches().length,
    open: showing,
    active: activeRow,
    // The field's own text, not the last one heard: a script that wrote it fired no `input`.
    setOpen: (next) => {
      if (next && input !== undefined) setText(input.value);
      setOpen(next);
    },
    setActive,
    pick,
  });

  rt.createEffect(
    () => undefined,
    () => {
      setMounted(true);
      const form = input?.form;
      // A reset fires no `input`; unheard, the next attribute written brings the old text back.
      const onReset = (): void => {
        if (input !== undefined) setText(input.defaultValue);
      };
      form?.addEventListener('reset', onReset);
      return () => form?.removeEventListener('reset', onReset);
    },
  );
  rt.createEffect(
    () => props.value ?? '',
    (value) => {
      setText(value);
    },
  );
  // New suggestions under the active row: it stays active only while it is still the same one.
  rt.createEffect(
    () => matches(),
    (next, previous) => {
      const row = rt.untrack(active);
      if (row >= 0 && next[row]?.value !== previous?.[row]?.value) setActive(-1);
    },
  );
  rt.createEffect(showing, (isShowing) => {
    if (isShowing) makeRoomForList(root);
  });
  rt.createEffect(activeRow, (row) => {
    // `?.()`: a DOM with no layout has no `scrollIntoView`, and that is no reason to lose the key.
    if (row >= 0) list?.children[row]?.scrollIntoView?.({ block: 'nearest' });
  });

  const describedBy = (): string =>
    [props['aria-describedby'], statusId].filter((id) => id !== undefined).join(' ');

  return (
    <span
      ref={(el: HTMLSpanElement) => {
        root = el;
      }}
      class={cx(styles['combobox'], props.class)}
    >
      <span class={cx(styles['control'], styles[`size-${props.size ?? 'md'}`])}>
        <Icon glyph={iconSearch} class={styles['icon']} size={props.size ?? 'md'} />
        <input
          ref={(el: HTMLInputElement) => {
            input = el;
          }}
          class={styles['input']}
          type="text"
          // One list at a time: the browser's own would open over the listbox.
          list={mounted() ? undefined : listId}
          role={mounted() ? 'combobox' : undefined}
          aria-autocomplete={mounted() ? 'list' : undefined}
          aria-expanded={mounted() ? ariaBool(showing()) : undefined}
          aria-controls={mounted() ? listId : undefined}
          aria-activedescendant={activeRow() >= 0 ? rowId(activeRow()) : undefined}
          id={props.id}
          name={props.name}
          value={text()}
          placeholder={props.placeholder}
          required={props.required === true}
          disabled={props.disabled === true}
          // The browser's own history dropdown would cover the suggestion list.
          autocomplete="off"
          aria-label={props['aria-label']}
          aria-describedby={describedBy()}
          aria-invalid={ariaBool(props['aria-invalid'])}
          onInput={(event) => {
            setText(event.currentTarget.value);
            // Only under the reader: text put back into a field they had left (`mountOver`) is heard
            // here too, and a list nobody is in has no blur to close it.
            setOpen(event.currentTarget.ownerDocument?.activeElement === event.currentTarget);
            setActive(-1);
            notify(event.currentTarget.value);
          }}
          onKeyDown={keys.onKeyDown}
          onClick={() => {
            if (!showing()) keys.open();
          }}
          onBlur={keys.close}
          onChange={(event) => {
            // Picking a suggestion is a decision, not a keystroke: it must not wait out the window.
            notify.cancel();
            props.onFilter?.(event.currentTarget.value);
          }}
        />
        {/* A thunk: the one branch mounting re-decides, and what a test re-walks after it. */}
        {thunk(() =>
          mounted() ? (
            comboboxList({
              id: listId,
              ref: (el) => {
                list = el;
              },
              rows: matches,
              open: showing,
              active: activeRow,
              rowId,
              pick,
              label: () => props['aria-label'],
              labelledBy: () =>
                props['aria-label'] === undefined && showing()
                  ? labelIds(input, () => useId('combobox-label'))
                  : undefined,
            })
          ) : (
            <datalist id={listId}>
              {nativeSuggestions(props.options, matches(), props.limit).map((option) => (
                <option value={option.value} label={option.hint} />
              ))}
            </datalist>
          ),
        )}
      </span>
      <p
        id={statusId}
        role="status"
        class={matches().length === 0 ? styles['empty'] : styles['status']}
      >
        {matches().length === 0
          ? ui.t(UI_KEYS.noResults)
          : ui.t(UI_KEYS.suggestions, { count: matches().length })}
      </p>
    </span>
  );
}
