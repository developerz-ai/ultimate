// The suggestions of a mounted Combobox: a listbox under the field, one option per match, wearing
// `SearchableSelect`'s list so the two pickers look alike. Split from `Combobox.tsx` by the
// 200-line target; it holds no state.

import type { JSX } from '@solidjs/web';
import type { ComboboxOption } from './combobox-filter';
import styles from './SearchableSelect.module.scss';

export interface ComboboxListView {
  readonly id: string;
  readonly ref: (el: HTMLDivElement) => void;
  readonly rows: () => readonly ComboboxOption[];
  readonly open: () => boolean;
  readonly active: () => number;
  readonly rowId: (index: number) => string;
  readonly pick: (index: number) => void;
  readonly label: () => string | undefined;
  /** The ids of the field's own `<label>`s, for a field with no `aria-label`. */
  readonly labelledBy: () => string | undefined;
}

export function comboboxList(view: ComboboxListView): JSX.Element {
  return (
    <div
      ref={view.ref}
      id={view.id}
      role="listbox"
      class={styles['listbox']}
      aria-label={view.label()}
      aria-labelledby={view.labelledBy()}
      hidden={!view.open()}
    >
      {view.rows().map((option, index) => (
        // biome-ignore lint/a11y/useKeyWithClickEvents: the field's own onKeyDown is the keyboard path to every row
        <div
          id={view.rowId(index)}
          role="option"
          tabindex={-1}
          class={styles['option']}
          aria-selected={index === view.active() ? 'true' : 'false'}
          // With a hint its name is the value alone; the hint describes it.
          aria-labelledby={option.hint === undefined ? undefined : `${view.rowId(index)}-label`}
          aria-describedby={option.hint === undefined ? undefined : `${view.rowId(index)}-hint`}
          data-active={index === view.active() ? 'true' : undefined}
          // Focus stays in the field: a press here would blur it and close the list first.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => view.pick(index)}
        >
          <span class={styles['optionLabel']} id={`${view.rowId(index)}-label`}>
            {option.value}
          </span>
          {option.hint === undefined ? null : (
            <span class={styles['description']} id={`${view.rowId(index)}-hint`}>
              {option.hint}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
