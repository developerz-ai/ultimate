// Multi-line text control. `field-sizing: content` grows the box natively where
// supported, with `rows` as the floor — no resize observer, no JS.

import type { JSX } from '@solidjs/web';
import { finiteOption } from '@ultimat3/core/page';
import { ariaBool } from '../a11y';
import { cx } from '../cx';
import { followed } from './field-state';
import styles from './Textarea.module.scss';

export interface TextareaProps {
  id?: string | undefined;
  name?: string | undefined;
  /** Written when it changes; what is typed stays until then. */
  value?: string | undefined;
  placeholder?: string | undefined;
  rows?: number | undefined;
  required?: boolean | undefined;
  disabled?: boolean | undefined;
  /**
   * Focus here when the page loads or a dialog opens (`showModal()`, a modal route): the first
   * field of a form whose first focusable thing is not where typing starts. At most one per scope:
   * the document, a dialog or a popover.
   */
  autofocus?: boolean | undefined;
  readonly?: boolean | undefined;
  maxlength?: number | undefined;
  /**
   * The native `minlength`: the browser stops a post whose value is shorter. Only a value a person
   * typed is checked, and an empty one is not: pair it with `required` to refuse a blank field.
   */
  minlength?: number | undefined;
  autoGrow?: boolean | undefined;
  class?: string | undefined;
  'aria-label'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  onInput?: JSX.EventHandlerUnion<HTMLTextAreaElement, InputEvent> | undefined;
  onBlur?: JSX.EventHandlerUnion<HTMLTextAreaElement, FocusEvent> | undefined;
}

/**
 * `<textarea>` has NO `value` attribute — its value is its text content, and the parser drops the
 * attribute silently, so `value={…}` rendered every admin edit box empty whatever the row held.
 * On the SERVER the leading newline is the serializer's, not the value's: the HTML parser strips
 * exactly one newline after `<textarea>`, so emitting it unconditionally is what makes a value that
 * itself starts with a newline survive the round trip. In a BROWSER no parser runs — an island
 * builds the element — so the value is a property, and the newline would be data.
 */
export function Textarea(props: TextareaProps): JSX.Element {
  const onServer = typeof document === 'undefined';
  let area: HTMLTextAreaElement | undefined;
  const value = followed(
    () => props.value ?? '',
    (next) => {
      if (area !== undefined && area.value !== next) area.value = next;
    },
  );
  return (
    <textarea
      ref={(el: HTMLTextAreaElement) => {
        area = el;
        // Beside the default: a value set by script has its caret at the end, where an edit goes on.
        el.value = value();
      }}
      class={cx(styles['textarea'], props.autoGrow === true && styles['autoGrow'], props.class)}
      id={props.id}
      name={props.name}
      placeholder={props.placeholder}
      rows={finiteOption('Textarea', 'rows', props.rows ?? 3)}
      required={props.required === true}
      disabled={props.disabled === true}
      autofocus={props.autofocus === true ? true : undefined}
      readonly={props.readonly === true}
      maxlength={props.maxlength}
      minlength={props.minlength}
      aria-label={props['aria-label']}
      aria-describedby={props['aria-describedby']}
      aria-invalid={ariaBool(props['aria-invalid'])}
      onInput={props.onInput}
      onBlur={props.onBlur}
      defaultValue={onServer ? undefined : value()}
    >
      {onServer ? `\n${value()}` : undefined}
    </textarea>
  );
}
