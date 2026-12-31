// The bar under a selection: how many rows it names, the caller's actions in a slot, and — when the
// list's filter matches more than the page — the "all matching" box. The count is a status region,
// so a screen reader hears each change without moving focus; a no-script form has no count.
//
// "All matching" is a native checkbox posting the FILTER under its own name, never a list of ids:
// with scripting off it is the same control in the same form as the row boxes.

import type { JSX } from '@solidjs/web';
import { finiteCount } from '@ultimat3/core/page';
import { cx } from '../cx';
import { UI_KEYS } from '../i18n-keys';
import { useUi } from '../theme/context';
import { solid } from '../theme/solid-adapter';
import styles from './BulkBar.module.scss';
import { followed } from './field-state';
import { slotOnce } from './slot-once';

/** Every row the list's filter matches, across pages: what the "all matching" box posts. */
export interface SelectionMatching {
  /** The field name the box posts under; the server reads its value as the filter to re-run. */
  readonly name: string;
  /** The list's filter as the server reads it back — the query string, a saved view id. Never ids. */
  readonly filter: string;
  /** How many rows the filter matches across every page. */
  readonly count: number;
}

export interface BulkBarProps {
  /**
   * Rows selected now. Absent — a scripting-off form, whose boxes change with nothing to recount
   * them — the bar shows no count and stays in reach as if something were selected.
   */
  count?: number | undefined;
  /** The bulk actions: buttons that submit the selection's form or call back. */
  children?: JSX.Element | undefined;
  /** Present when the filter matches more rows than the page shows. */
  matching?: SelectionMatching | undefined;
  /** Whether "all matching" is the selection. */
  allMatching?: boolean | undefined;
  /**
   * Callback mode for the "all matching" box: once it answers, the box shows `allMatching` again,
   * so a change the caller declines is not left ticked. Absent, it is a plain form control.
   */
  onAllMatching?: ((on: boolean) => void) | undefined;
  /** Callback mode: the clear button. Absent, no clear button — a no-script page reloads instead. */
  onClear?: (() => void) | undefined;
  /** The id of the `<form>` the "all matching" box submits with. */
  form?: string | undefined;
  class?: string | undefined;
}

export function BulkBar(props: BulkBarProps): JSX.Element {
  const actions = slotOnce(() => props.children);
  const ui = useUi();
  const rt = solid();
  const count = (): number | undefined =>
    props.count === undefined ? undefined : finiteCount('BulkBar', 'count', props.count);
  const all = (): boolean => props.allMatching === true;
  const onAllMatching = (event: Event & { currentTarget: HTMLInputElement }): void => {
    props.onAllMatching?.(event.currentTarget.checked);
    event.currentTarget.checked = all();
  };

  const live = rt.createMemo((): boolean => props.onAllMatching !== undefined);
  const filter = rt.createMemo((): string | undefined => props.matching?.filter);

  // One box for each filter, and one for each mode: a tick, and what a form reset gives back, are
  // for the filter they were made on. A new count is read in the text, and is no new box.
  const matchingBox = (): JSX.Element => {
    filter();
    const callbacks = live();
    let box: HTMLInputElement | undefined;
    const first = followed(all, (next) => {
      if (box !== undefined) box.checked = next;
    });
    return (
      <label class={styles['matching']}>
        <input
          ref={(el: HTMLInputElement) => {
            box = el;
          }}
          type="checkbox"
          name={props.matching?.name}
          value={props.matching?.filter}
          form={props.form}
          // In callback mode the caller holds the tick: a form reset, which it does not hear, is no
          // change of it.
          defaultChecked={callbacks ? all() : first()}
          onChange={callbacks ? onAllMatching : undefined}
        />
        {ui.t(UI_KEYS.selectionMatching, {
          count: finiteCount('BulkBar', 'matching.count', props.matching?.count ?? 0),
        })}
      </label>
    );
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: a named group of controls, not a form's fieldset
    <div
      class={cx(styles['bar'], props.class)}
      role="group"
      aria-label={ui.t(UI_KEYS.selectionBar)}
      data-count={count() === undefined ? undefined : String(count())}
      data-edge-bar=""
    >
      {props.count === undefined ? null : (
        // One node while the count lives: a status region replaced on each change says nothing.
        <p class={styles['count']} role="status">
          {ui.t(UI_KEYS.selectionCount, { count: count() ?? 0 })}
        </p>
      )}
      {props.matching === undefined ? null : matchingBox()}
      {props.onClear === undefined ? null : (
        <button type="button" class={styles['clear']} onClick={() => props.onClear?.()}>
          {ui.t(UI_KEYS.selectionClear)}
        </button>
      )}
      {actions() === undefined ? null : <div class={styles['actions']}>{actions()}</div>}
    </div>
  );
}
