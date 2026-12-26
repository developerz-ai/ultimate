// Native <select>. Deliberately not a custom listbox: the platform control wins
// on mobile, on keyboard, and with screen readers.

import type { JSX } from '@solidjs/web';
import { ariaBool } from '../a11y';
import { cx } from '../cx';
import { heldPick } from './field-state';
import styles from './Select.module.scss';
import type { Size } from './variants';

export interface SelectOption {
  value: string;
  /** Already-translated option text. */
  label: string;
  disabled?: boolean | undefined;
}

export interface SelectProps {
  options: readonly SelectOption[];
  id?: string | undefined;
  name?: string | undefined;
  /** Picked when it changes; the reader's own pick stays until then. */
  value?: string | undefined;
  /** Rendered as a disabled first option, so it is never a submittable value. */
  placeholder?: string | undefined;
  size?: Size | undefined;
  required?: boolean | undefined;
  disabled?: boolean | undefined;
  class?: string | undefined;
  'aria-label'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
  onChange?: JSX.EventHandlerUnion<HTMLSelectElement, Event> | undefined;
}

/**
 * `<select>` has NO `value` attribute — the selected option carries `selected`, and the parser
 * drops the attribute silently, so `value={…}` rendered every admin edit control on its first
 * option whatever the row held. The placeholder takes the selection when nothing matches, which
 * is also what keeps an unset field unsubmittable: that option is `disabled`.
 */
export function Select(props: SelectProps): JSX.Element {
  let select: HTMLSelectElement | undefined;
  // Held, not read off the prop: an option whose label or `disabled` changed is drawn again, and
  // drawn from the prop it took the reader's pick with it.
  const held = heldPick(
    () => props.value,
    () => select,
  );
  const matched = (value: string | undefined): boolean =>
    props.options.some((option) => option.value === (value ?? ''));
  return (
    <span class={cx(styles['wrap'], styles[`size-${props.size ?? 'md'}`], props.class)}>
      <select
        ref={(el: HTMLSelectElement) => {
          select = el;
          el.addEventListener('change', () => held.pick(el.value));
        }}
        class={styles['select']}
        id={props.id}
        name={props.name}
        required={props.required === true}
        disabled={props.disabled === true}
        aria-label={props['aria-label']}
        aria-describedby={props['aria-describedby']}
        aria-invalid={ariaBool(props['aria-invalid'])}
        onChange={props.onChange}
      >
        {props.placeholder === undefined ? null : (
          <option
            value=""
            disabled
            defaultSelected={!matched(held.first())}
            selected={!matched(held.now())}
          >
            {props.placeholder}
          </option>
        )}
        {props.options.map((option) => (
          <option
            value={option.value}
            disabled={option.disabled === true}
            defaultSelected={option.value === (held.first() ?? '')}
            selected={option.value === (held.now() ?? '')}
          >
            {option.label}
          </option>
        ))}
      </select>
      <span aria-hidden="true" class={styles['chevron']} />
    </span>
  );
}
