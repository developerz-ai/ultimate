// Native checkbox with a token-drawn indicator. The label element wraps the
// input, so the whole row is a hit target without a manual `for`/`id` pairing.

import type { JSX } from '@solidjs/web';
import { ariaBool } from '../a11y';
import { cx } from '../cx';
import styles from './Checkbox.module.scss';
import { followed } from './field-state';

export interface CheckboxProps {
  /** Already-translated label. Required — an unlabelled checkbox is a bug. */
  label: string;
  id?: string | undefined;
  name?: string | undefined;
  value?: string | undefined;
  /**
   * The id of the `<form>` this box submits with, when it cannot sit inside it — a row checkbox in
   * a table whose page already holds another form. The platform's own association, no script.
   */
  form?: string | undefined;
  /** Written when it changes; a tick stays until then. */
  checked?: boolean | undefined;
  /** Tri-state for "some children selected". The ONLY thing mirrored to `aria-checked`. */
  indeterminate?: boolean | undefined;
  disabled?: boolean | undefined;
  required?: boolean | undefined;
  description?: string | undefined;
  class?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  onChange?: JSX.EventHandlerUnion<HTMLInputElement, Event> | undefined;
}

export function Checkbox(props: CheckboxProps): JSX.Element {
  let input: HTMLInputElement | undefined;
  const checked = followed(
    () => props.checked === true,
    (next) => {
      if (input !== undefined) input.checked = next;
    },
  );
  return (
    <label class={cx(styles['row'], props.class)}>
      <input
        ref={(el: HTMLInputElement) => {
          input = el;
        }}
        class={styles['input']}
        type="checkbox"
        id={props.id}
        name={props.name}
        value={props.value}
        form={props.form}
        defaultChecked={checked()}
        disabled={props.disabled === true}
        required={props.required === true}
        // Only "mixed" is set here. `indeterminate` is an IDL property with no attribute form, so
        // ARIA is the sole server-side lever for it — whereas a plain checked/unchecked box already
        // maps from the native `checked` state, and an `aria-checked` mirroring it would FREEZE the
        // announced state: on the no-JS path a user ticks the box, the native state changes, the
        // attribute does not, and ARIA wins in the accessibility tree.
        aria-checked={props.indeterminate === true ? 'mixed' : undefined}
        aria-describedby={props['aria-describedby']}
        aria-invalid={ariaBool(props['aria-invalid'])}
        onChange={props.onChange}
      />
      <span
        aria-hidden="true"
        class={styles['box']}
        data-mixed={props.indeterminate === true ? 'true' : undefined}
      />
      <span class={styles['text']}>
        <span class={styles['label']}>{props.label}</span>
        {props.description === undefined ? null : (
          <span class={styles['description']}>{props.description}</span>
        )}
      </span>
    </label>
  );
}
