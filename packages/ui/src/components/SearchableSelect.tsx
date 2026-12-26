// One — or many — of a long, closed list, chosen by typing, where the posted value is not the
// label. Without script it IS a native `<select>` (`multiple`, `<optgroup>`), which posts the same
// `name` and values; with script an effect swaps in a WAI-ARIA combobox whose text is never posted:
// a second native select, unseen, holds the picks, so a half-typed name cannot reach the server.

import type { JSX } from '@solidjs/web';
import { finiteCount, finiteOption } from '@ultimat3/core/page';
import { ariaBool, labelIds, useId } from '../a11y';
import { cx } from '../cx';
import { DEBOUNCE_DEFAULT_MS, debounce } from '../debounce';
import { UI_KEYS } from '../i18n-keys';
import { useUi } from '../theme/context';
import { solid } from '../theme/solid-adapter';
import { COMBOBOX_LIMIT } from './combobox-filter';
import { onFormReset } from './field-state';
import { keepFocus } from './focus-kept';
import { makeRoomForList } from './list-room';
import styles from './SearchableSelect.module.scss';
import { SearchableSelectChips } from './SearchableSelectChips';
import { SearchableSelectNative } from './SearchableSelectNative';
import { searchableKeys } from './searchable-select-keys';
import type { SearchableOption, SearchableView } from './searchable-select-view';
import { checkOptions, chosenOptions, searchableView } from './searchable-select-view';
import { thunk } from './thunk';
import type { Size } from './variants';

interface SearchableSelectBase {
  /** The form field name every chosen value posts under. */
  name: string;
  /** Unique by `value`; a group's options adjacent. Chosen values must be among them. */
  options: readonly SearchableOption[];
  /**
   * The caller searches: called `debounceMs` after typing stops, and hands back `options`. The
   * list is then shown as given, never filtered again here; keep the chosen options in it.
   */
  onSearch?: ((query: string) => void) | undefined;
  /** Debounce window for `onSearch`, in ms. Read once. */
  debounceMs?: number | undefined;
  /** Rows shown at most; past it the control says "first N of M". Default `COMBOBOX_LIMIT`. */
  limit?: number | undefined;
  /** Already translated: what an empty one says. Without it, `ui.select.none`. */
  placeholder?: string | undefined;
  /** Lands on whichever control is live, so `Field`'s `<label for>` names it in both modes. */
  id?: string | undefined;
  required?: boolean | undefined;
  disabled?: boolean | undefined;
  size?: Size | undefined;
  class?: string | undefined;
  'aria-label'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
}

export interface SearchableSelectOneProps extends SearchableSelectBase {
  multiple?: false | undefined;
  /** The chosen value; absent is nothing chosen. */
  value?: string | undefined;
  onChange?: ((value: string) => void) | undefined;
}

export interface SearchableSelectManyProps extends SearchableSelectBase {
  multiple: true;
  value?: readonly string[] | undefined;
  onChange?: ((values: readonly string[]) => void) | undefined;
}

export type SearchableSelectProps = SearchableSelectOneProps | SearchableSelectManyProps;

const valuesOf = (props: SearchableSelectProps): readonly string[] => {
  if (props.multiple === true) return props.value ?? [];
  return props.value === undefined ? [] : [props.value];
};

export function SearchableSelect(props: SearchableSelectProps): JSX.Element {
  const ui = useUi();
  const rt = solid();
  const base = props.id ?? useId('searchable-select');
  const listId = `${base}-list`;
  const statusId = `${base}-status`;
  // The seed, read once on purpose: the effect below follows `value` from here on.
  const initial = rt.untrack(() => valuesOf(props));
  /** Their options, in the list's order: a reset needs them, and a search may have left them out. */
  const drawn = rt.untrack(() => props.options.filter(({ value }) => initial.includes(value)));
  // Under `onSearch` alone: what is taken out of a local list is no longer offered, picked or not.
  const kept = (): readonly SearchableOption[] => (props.onSearch === undefined ? [] : drawn);
  const [mounted, setMounted] = rt.createSignal(false, { ownedWrite: true });
  const [chosen, setChosen] = rt.createSignal<readonly string[]>(initial, { ownedWrite: true });
  const isChosen = (value: string): boolean => chosen().includes(value);
  // `null` is "not typing": the field shows the chosen label. Free text lives only here.
  const [query, setQuery] = rt.createSignal<string | null>(null);
  const [open, setOpen] = rt.createSignal(false);
  const [active, setActive] = rt.createSignal(-1);
  let select: HTMLSelectElement | undefined;
  let posted: HTMLSelectElement | undefined;
  let input: HTMLInputElement | undefined;
  let list: HTMLDivElement | undefined;
  let root: HTMLSpanElement | undefined;
  const many = (): boolean => props.multiple === true;

  const notify = debounce(
    (text: string) => props.onSearch?.(text),
    finiteOption('SearchableSelect', 'debounceMs', props.debounceMs ?? DEBOUNCE_DEFAULT_MS),
  );

  // One pass per keystroke: the rows, the status text and its class, and every key handler read
  // the view, and a plain function re-ran the O(n) check and ranking once per read.
  // A keystroke's handler asks for the view its new query WILL draw (Solid 2 lands the write at the
  // next flush), and the memo then asks for the same one: the last answer is kept, so it is one
  // O(n) pass per keystroke, not two.
  // Observe option properties even when a caller keeps the same array, such as translated labels.
  const rankedOptions = rt.createMemo(() =>
    props.options.map(({ value, label, group, disabled, description, keywords }) => ({
      value,
      label,
      group,
      disabled,
      description,
      keywords: keywords === undefined ? undefined : [...keywords],
    })),
  );
  let last: { options: unknown; text: string; limit: number; view: SearchableView } | undefined;
  const viewAt = (query: string | null): SearchableView => {
    const limit = finiteCount('SearchableSelect', 'limit', props.limit ?? COMBOBOX_LIMIT, 0);
    // Under `onSearch` the caller already matched: ranking again could drop what it found.
    const text = props.onSearch === undefined ? (query ?? '') : '';
    const options = rankedOptions();
    if (last?.options === options && last.text === text && last.limit === limit) return last.view;
    last = { options, text, limit, view: searchableView(options, text, limit) };
    return last.view;
  };
  const view = rt.createMemo((): SearchableView => {
    checkOptions(
      rankedOptions(),
      chosen().filter((value) => !kept().some((option) => option.value === value)),
    );
    return viewAt(query());
  });
  const picked = (): readonly SearchableOption[] =>
    chosenOptions([...kept(), ...props.options], chosen());
  /**
   * What the form can send, in the list's order, as the server's select does. What a search hands
   * back has no order of its own: the first ones, then as picked.
   */
  const sendable = (): readonly string[] => {
    const values = new Set([...drawn.map(({ value }) => value), ...chosen()]);
    if (props.onSearch !== undefined) return [...values];
    return props.options.map(({ value }) => value).filter((value) => values.has(value));
  };
  const placeholder = (): string => props.placeholder ?? ui.t(UI_KEYS.selectNone);
  const text = (): string => query() ?? (many() ? '' : (picked()[0]?.label ?? ''));

  const commit = (next: readonly string[]): void => {
    setChosen(next);
    if (props.multiple === true) props.onChange?.(next);
    else props.onChange?.(next[0] ?? '');
  };

  const keys = searchableKeys({
    view,
    viewAt,
    chosen,
    multiple: many,
    open,
    active,
    query,
    setOpen,
    setActive,
    setQuery,
    commit,
  });

  rt.createEffect(
    () => valuesOf(props),
    (value) => {
      setChosen(value);
    },
  );
  let held = false;
  /** With the page's own `value`; as text: read again, it is another array of the same picks. */
  const picks = (): string => rt.untrack(() => JSON.stringify([chosen(), valuesOf(props)]));
  // The native select is the one in the page as this is asked for.
  onFormReset(
    rt,
    () => select,
    () => {
      const found = picks();
      return () => {
        setQuery(null);
        setOpen(false);
        // A value the page gave in the same turn stands. Given by a `reset` listener of its own, it
        // may have been drawn before the browser reset what is sent.
        if (picks() === found) {
          const offered = new Set(sendable());
          commit(initial.filter((value) => offered.has(value)));
        } else {
          for (const option of posted?.options ?? []) option.selected = isChosen(option.value);
        }
        // The same for the field, which it emptied.
        if (input !== undefined) input.value = rt.untrack(text);
      };
    },
  );
  /** The field's ref. It runs before the element is in the document, so the focus waits for the swap. */
  const adopt = (el: HTMLInputElement): void => {
    input = el;
    queueMicrotask(() => {
      // The swap: the select held focus, so the field takes it — the reader is never dropped.
      if (held) el.focus();
    });
  };
  rt.createEffect(
    () => undefined,
    () => {
      let disposed = false;
      // This runs inside the island's draw, and `mountOver` puts a pick made before the mount back
      // into the select right AFTER it. So the select stays one microtask longer: long enough to
      // hear that (`adoptNative`), too short to be painted.
      queueMicrotask(() => {
        if (disposed) return;
        held = select !== undefined && document.activeElement === select;
        setMounted(true);
      });
      return () => {
        disposed = true;
        notify.cancel();
      };
    },
  );
  // Clear and a chip's own button go with what they take away: a key on one goes on in the field.
  keepFocus(
    rt,
    () => root,
    chosen,
    () => input ?? null,
  );
  rt.createEffect(
    () => open(),
    (isOpen) => {
      if (isOpen) makeRoomForList(root);
    },
  );
  rt.createEffect(
    () => (open() ? active() : -1),
    (row) => {
      if (row < 0) return;
      // `?.()`: a DOM with no layout (jsdom, a test harness) has no `scrollIntoView`, and a missing
      // scroll is no reason to lose the keystroke that asked for it.
      list?.querySelector(`[id="${base}-row-${row}"]`)?.scrollIntoView?.({ block: 'nearest' });
    },
  );

  const status = (): string => {
    if (!open()) return '';
    const { rows, total } = view();
    if (total === 0) return ui.t(UI_KEYS.noResults);
    return rows.length < total ? ui.t(UI_KEYS.selectMore, { shown: rows.length, total }) : '';
  };

  /** On the ref, not from the effect: new `options` rebuild the select, and each one must be heard. */
  const adoptNative = (el: HTMLSelectElement): void => {
    select = el;
    el.addEventListener('change', () =>
      commit(Array.from(el.selectedOptions, (option) => option.value)),
    );
  };

  const native = (): JSX.Element => {
    // Refused here too: the server render never reaches `view()`, and it is the one that ships.
    // `chosen` untracked: a pick rebuilt the select it was made in, and the new one had no focus.
    const seed = rt.untrack(chosen);
    checkOptions(props.options, seed);
    return (
      <SearchableSelectNative
        ref={adoptNative}
        name={props.name}
        options={props.options}
        chosen={seed}
        multiple={many()}
        placeholder={placeholder()}
        id={props.id}
        required={props.required}
        disabled={props.disabled}
        size={props.size}
        aria-label={props['aria-label']}
        aria-describedby={props['aria-describedby']}
        aria-invalid={props['aria-invalid']}
      />
    );
  };

  const listbox = (): JSX.Element => (
    <div
      ref={(el: HTMLDivElement) => {
        list = el;
      }}
      id={listId}
      role="listbox"
      class={styles['listbox']}
      aria-label={props['aria-label']}
      // Open, it is in the tree and needs a name: the field's own labels, by reference. Closed it
      // is `hidden`, so nothing is read and no id is minted for it.
      aria-labelledby={
        props['aria-label'] === undefined && open()
          ? labelIds(input, () => useId('searchable-select-label'))
          : undefined
      }
      aria-multiselectable={many() ? 'true' : undefined}
      hidden={!open()}
    >
      {view().rows.map((row, index) => (
        <>
          {row.opensGroup === undefined ? null : (
            <div class={styles['group']} role="presentation" data-group={row.opensGroup}>
              {row.opensGroup}
            </div>
          )}
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: the combobox's own onKeyDown is the keyboard path to every row */}
          <div
            id={`${base}-row-${index}`}
            role="option"
            tabindex={-1}
            class={styles['option']}
            aria-selected={isChosen(row.option.value) ? 'true' : 'false'}
            aria-disabled={row.option.disabled === true ? 'true' : undefined}
            // With a description its name is the label alone; the description describes it.
            aria-labelledby={
              row.option.description === undefined ? undefined : `${base}-row-${index}-label`
            }
            aria-describedby={
              row.option.description === undefined ? undefined : `${base}-row-${index}-desc`
            }
            data-active={index === active() ? 'true' : undefined}
            data-value={row.option.value}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => keys.pickRow(index)}
          >
            <span class={styles['optionLabel']} id={`${base}-row-${index}-label`}>
              {row.option.label}
            </span>
            {row.option.description === undefined ? null : (
              <span class={styles['description']} id={`${base}-row-${index}-desc`}>
                {row.option.description}
              </span>
            )}
          </div>
        </>
      ))}
    </div>
  );

  const enhanced = (): JSX.Element => (
    <span class={styles['enhanced']}>
      {many() && picked().length > 0 ? (
        <SearchableSelectChips
          chosen={picked()}
          disabled={props.disabled}
          onRemove={(value) => commit(chosen().filter((v) => v !== value))}
        />
      ) : null}
      <span class={cx(styles['control'], styles[`size-${props.size ?? 'md'}`])}>
        <input
          ref={adopt}
          class={styles['input']}
          type="text"
          role="combobox"
          id={props.id}
          value={text()}
          placeholder={placeholder()}
          disabled={props.disabled === true}
          autocomplete="off"
          aria-autocomplete="list"
          aria-expanded={open() ? 'true' : 'false'}
          aria-controls={listId}
          aria-activedescendant={open() && active() >= 0 ? `${base}-row-${active()}` : undefined}
          aria-required={props.required === true ? 'true' : undefined}
          aria-label={props['aria-label']}
          aria-describedby={[props['aria-describedby'], statusId].filter(Boolean).join(' ')}
          aria-invalid={ariaBool(props['aria-invalid'])}
          onInput={(event) => {
            keys.typed(event.currentTarget.value);
            notify(event.currentTarget.value);
          }}
          onKeyDown={keys.onKeyDown}
          onClick={() => keys.toggle()}
          onBlur={() => keys.close()}
        />
        {chosen().length > 0 && (many() || props.required !== true) ? (
          <button
            type="button"
            class={styles['clear']}
            disabled={props.disabled === true}
            data-clear="true"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              keys.close();
              commit([]);
            }}
          >
            {ui.t(UI_KEYS.selectClear)}
          </button>
        ) : null}
      </span>
      {/*
        What the form sends, and what refuses a submit with nothing chosen: a native control, so the
        browser resets it with the form. `multiple`, or it would choose the first by itself; only the
        first ones and the picks, for a list may be long. It is no stop of its own.
      */}
      <select
        ref={(el: HTMLSelectElement) => {
          posted = el;
        }}
        class={styles['quiet']}
        name={props.name}
        multiple
        required={props.required === true}
        disabled={props.disabled === true}
        tabindex={-1}
        aria-hidden="true"
        onFocus={() => input?.focus()}
      >
        {sendable().map((value) => (
          <option
            value={value}
            defaultSelected={initial.includes(value)}
            selected={isChosen(value)}
          />
        ))}
      </select>
      {listbox()}
      <p id={statusId} role="status" class={status() === '' ? styles['quiet'] : styles['status']}>
        {status()}
      </p>
    </span>
  );

  return (
    <span
      ref={(el: HTMLSpanElement) => {
        root = el;
      }}
      class={cx(styles['root'], props.class)}
      data-mounted={mounted() ? 'true' : 'false'}
    >
      {/* A thunk: the one branch the swap re-decides, and what a test re-walks after it. */}
      {thunk(() => (mounted() ? enhanced() : native()))}
    </span>
  );
}
