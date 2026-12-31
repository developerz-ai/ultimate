// The ⌘K palette: a filter field over a list of commands and destinations, in a NON-modal
// `<dialog>` driven by its `open` attribute — never `showModal()`, so a test harness with no dialog
// methods and a server with no DOM both render it the same way.
//
// Controlled and presentational: the open flag, the query and the active item all live in the
// caller, and the rules (`filterItems`, `stepActive`, `keyAction`) live in
// `command-palette-view.ts` so the caller does not rewrite them. Renders closed on the server
// unless told otherwise; with scripting off it is inert markup. Items carrying a `group` render
// under one `role="group"` heading per run; `useCommandPalette` is the shell that owns the open
// flag, the query, `⌘K` and focus.

import type { JSX } from '@solidjs/web';
import { useId } from '../a11y';
import { cx } from '../cx';
import { UI_KEYS } from '../i18n-keys';
import { useUi } from '../theme/context';
import { solid } from '../theme/solid-adapter';
import styles from './CommandPalette.module.scss';
import { type CommandPaletteItem, groupItems } from './command-palette-view';
import { Kbd } from './Kbd';
import { thunk } from './thunk';

/** Every string the palette renders, already translated. */
export interface CommandPaletteLabels {
  /** The dialog's accessible name. */
  readonly title: string;
  readonly filterLabel: string;
  readonly filterPlaceholder: string;
  /** Shown in place of the list when no item matches. */
  readonly emptyText: string;
  /** The `<Kbd>` beside the filter — "Esc" in the page's language. */
  readonly escHint: string;
}

export interface CommandPaletteProps {
  open: boolean;
  labels: CommandPaletteLabels;
  query: string;
  /** Already filtered — `filterItems(all, query)` is the caller's one line. */
  items: readonly CommandPaletteItem[];
  /** The roving selection; `settleActive`/`stepActive` keep it inside `items`. */
  activeId?: string | undefined;
  onQueryInput: (value: string) => void;
  /** The raw key event; `keyAction(event.key)` says what it means. */
  onFilterKeyDown: (event: KeyboardEvent) => void;
  onHoverItem: (id: string) => void;
  onRunItem: (id: string) => void;
  onClose: () => void;
  /** Items are being fetched for the query (`onQuery`): says so where the list goes. */
  loading?: boolean | undefined;
  /** The element's id, so a trigger can name it with `aria-controls`. */
  id?: string | undefined;
  /** Refs out, so a caller can read focus or the attribute behind its own capability guard. */
  filterRef?: ((el: HTMLInputElement) => void) | undefined;
  dialogRef?: ((el: HTMLDialogElement) => void) | undefined;
  class?: string | undefined;
}

export function CommandPalette(props: CommandPaletteProps): JSX.Element {
  const rt = solid();
  const ui = useUi();
  // A combobox over a listbox, as `SearchableSelect` is: focus never leaves the field, and the active
  // row is `aria-activedescendant`, which is what says to a screen reader what Enter will run.
  const base = useId('palette');
  const listId = `${base}-list`;
  const rowId = (index: number): string => `${base}-row-${index}`;
  let dialogEl: HTMLDialogElement | undefined;
  let filterEl: HTMLInputElement | undefined;
  // The pointer has not moved since the palette opened or a key was pressed. A row that lands under
  // it then, by the opening or by the list's own scroll, is entered all the same, and must not take
  // the selection from the row the reader is on.
  let pointerStill = false;

  /** Whether the list is drawn: loading, and nothing found, each show a line in its place. */
  const listed = (): boolean => props.loading !== true && props.items.length > 0;
  const status = (): string => {
    if (props.loading === true) return ui.t(UI_KEYS.loading);
    return props.items.length === 0 ? props.labels.emptyText : '';
  };
  const activeIndex = (): number => props.items.findIndex((item) => item.id === props.activeId);

  // The attribute is ALSO written imperatively: a JSX-bound `open` compiles to a property
  // assignment on the client, which a fake DOM never reflects; `setAttribute` is what a browser
  // and a harness answer alike. Focus follows the write — an element under `display: none`
  // ignores `.focus()`, so it cannot be called from the caller's own open handler.
  rt.createEffect(
    () => props.open,
    (open) => {
      if (dialogEl === undefined) return;
      if (open) {
        pointerStill = true;
        dialogEl.setAttribute('open', '');
        if (filterEl !== undefined && typeof filterEl.focus === 'function') filterEl.focus();
      } else {
        dialogEl.removeAttribute('open');
      }
    },
  );
  rt.createEffect(
    // Runs for other results under the same index too: an effect runs when what it READ is written.
    () => (props.open && listed() ? activeIndex() : -1),
    (index) => {
      if (index < 0 || !pointerStill) return;
      // `?.()`: a DOM with no layout (a test harness) has no `scrollIntoView`.
      dialogEl?.querySelector(`[id="${rowId(index)}"]`)?.scrollIntoView?.({ block: 'nearest' });
    },
  );

  const onKeyDown = (event: KeyboardEvent): void => {
    pointerStill = true;
    props.onFilterKeyDown(event);
  };

  /** The runs, each with the place of its first row in the whole list. */
  const runs = () => {
    let next = 0;
    return groupItems(props.items).map((run) => {
      const first = next;
      next += run.items.length;
      return { ...run, first };
    });
  };

  const row = (item: CommandPaletteItem, index: number): JSX.Element => (
    <li role="presentation">
      {/* A native button, never a row with a handler. No Tab stop: the field is the only one. */}
      <button
        type="button"
        role="option"
        id={rowId(index)}
        class={styles['item']}
        aria-selected={item.id === props.activeId ? 'true' : 'false'}
        data-active={item.id === props.activeId ? 'true' : undefined}
        tabindex={-1}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => props.onRunItem(item.id)}
        onMouseEnter={() => {
          if (!pointerStill) props.onHoverItem(item.id);
        }}
        onMouseMove={() => {
          if (!pointerStill) return;
          pointerStill = false;
          props.onHoverItem(item.id);
        }}
        onKeyDown={onKeyDown}
      >
        <span class={styles['label']}>{item.label}</span>
        {item.hint === '' ? null : <span class={styles['hint']}>{item.hint}</span>}
      </button>
    </li>
  );

  return (
    <dialog
      ref={(el: HTMLDialogElement) => {
        dialogEl = el;
        props.dialogRef?.(el);
      }}
      id={props.id}
      open={props.open ? true : undefined}
      class={cx(styles['palette'], props.class)}
      aria-label={props.labels.title}
      onCancel={(event: Event) => {
        event.preventDefault();
        props.onClose();
      }}
    >
      <div class={styles['panel']}>
        <div class={styles['filterRow']}>
          <input
            ref={(el: HTMLInputElement) => {
              filterEl = el;
              props.filterRef?.(el);
            }}
            type="text"
            role="combobox"
            class={styles['filter']}
            autocomplete="off"
            aria-label={props.labels.filterLabel}
            aria-autocomplete="list"
            aria-expanded={props.open && listed() ? 'true' : 'false'}
            aria-controls={listed() ? listId : undefined}
            aria-activedescendant={
              props.open && listed() && activeIndex() >= 0 ? rowId(activeIndex()) : undefined
            }
            placeholder={props.labels.filterPlaceholder}
            value={props.query}
            onInput={(event) => props.onQueryInput(event.currentTarget.value)}
            onKeyDown={onKeyDown}
          />
          <Kbd>{props.labels.escHint}</Kbd>
        </div>
        {/* Always there: a region that arrives with its words in it is one few readers hear. */}
        <p class={status() === '' ? undefined : styles['empty']} role="status">
          {thunk(status)}
        </p>
        {listed() ? (
          <div
            id={listId}
            role="listbox"
            aria-label={props.labels.filterLabel}
            class={styles['list']}
          >
            {runs().map((run, index) => {
              const groupId = `${base}-group-${index}`;
              const rows = (): JSX.Element => (
                <ul role="presentation" class={styles['run']}>
                  {run.items.map((item, at) => row(item, run.first + at))}
                </ul>
              );
              return run.group === undefined ? (
                rows()
              ) : (
                // biome-ignore lint/a11y/useSemanticElements: commands, not form controls; a fieldset is a form's group
                <div role="group" aria-labelledby={groupId}>
                  <p role="presentation" class={styles['groupLabel']} id={groupId}>
                    {run.group}
                  </p>
                  {rows()}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </dialog>
  );
}
