// Single-line text control. No `type="number"` convenience wrapper: numeric
// input uses `inputmode` + a text type so locale decimal separators survive.

import type { JSX } from '@solidjs/web';
import { ariaBool } from '../a11y';
import { cx } from '../cx';
import { followed } from './field-state';
import styles from './Input.module.scss';
import { slotOnce } from './slot-once';
import type { Size } from './variants';

export type InputType =
  'text' | 'email' | 'password' | 'search' | 'tel' | 'url' | 'date' | 'time' | 'datetime-local';

export interface InputProps {
  id?: string | undefined;
  name?: string | undefined;
  type?: InputType | undefined;
  /** Written when it changes; what is typed stays until then. */
  value?: string | undefined;
  placeholder?: string | undefined;
  size?: Size | undefined;
  required?: boolean | undefined;
  disabled?: boolean | undefined;
  /**
   * Focus here when the page loads or a dialog opens (`showModal()`, a modal route): the first
   * field of a form whose first focusable thing is not where typing starts. At most one per scope:
   * the document, a dialog or a popover.
   */
  autofocus?: boolean | undefined;
  readonly?: boolean | undefined;
  autocomplete?: string | undefined;
  inputmode?: 'text' | 'numeric' | 'decimal' | 'tel' | 'email' | 'url' | 'search' | undefined;
  maxlength?: number | undefined;
  /**
   * The native `minlength`: the browser stops a post whose value is shorter. Only a value a person
   * typed is checked, and an empty one is not: pair it with `required` to refuse a blank field.
   */
  minlength?: number | undefined;
  /**
   * The native `pattern`: a regular expression the whole value must match before the post. The
   * browser applies it to `text`, `search`, `url`, `tel`, `email` and `password` only; `date`,
   * `time` and `datetime-local` ignore it. An empty value is not checked, as with `minlength`.
   */
  pattern?: string | undefined;
  /** Non-interactive adornments; keep them icons or units, never controls. */
  prefix?: JSX.Element | undefined;
  suffix?: JSX.Element | undefined;
  class?: string | undefined;
  'aria-label'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  onInput?: JSX.EventHandlerUnion<HTMLInputElement, InputEvent> | undefined;
  onChange?: JSX.EventHandlerUnion<HTMLInputElement, Event> | undefined;
  onBlur?: JSX.EventHandlerUnion<HTMLInputElement, FocusEvent> | undefined;
}

export function Input(props: InputProps): JSX.Element {
  const prefix = slotOnce(() => props.prefix);
  const suffix = slotOnce(() => props.suffix);
  let input: HTMLInputElement | undefined;
  const value = followed(
    () => props.value ?? '',
    (next) => {
      if (input !== undefined && input.value !== next) input.value = next;
    },
  );
  return (
    <span
      class={cx(styles['wrap'], styles[`size-${props.size ?? 'md'}`], props.class)}
      data-disabled={props.disabled === true ? 'true' : undefined}
    >
      {prefix() === undefined ? null : (
        <span aria-hidden="true" class={styles['adornment']}>
          {prefix()}
        </span>
      )}
      <input
        ref={(el: HTMLInputElement) => {
          input = el;
          // Beside the default: a value set by script has its caret at the end, where an edit goes on.
          el.value = value();
        }}
        class={styles['input']}
        id={props.id}
        name={props.name}
        type={props.type ?? 'text'}
        defaultValue={value()}
        placeholder={props.placeholder}
        required={props.required === true}
        disabled={props.disabled === true}
        readonly={props.readonly === true}
        autofocus={props.autofocus === true ? true : undefined}
        autocomplete={props.autocomplete}
        inputmode={props.inputmode}
        maxlength={props.maxlength}
        minlength={props.minlength}
        pattern={props.pattern}
        aria-label={props['aria-label']}
        aria-describedby={props['aria-describedby']}
        aria-invalid={ariaBool(props['aria-invalid'])}
        onInput={props.onInput}
        onChange={props.onChange}
        onBlur={props.onBlur}
      />
      {suffix() === undefined ? null : (
        <span aria-hidden="true" class={styles['adornment']}>
          {suffix()}
        </span>
      )}
    </span>
  );
}
