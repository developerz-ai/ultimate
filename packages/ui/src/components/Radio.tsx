// Radio group. Rendered as a <fieldset>/<legend> so the group has a name, and as
// one native radio per option so arrow-key navigation is the platform's job.

import type { JSX } from '@solidjs/web';
import { useId } from '../a11y';
import { cx } from '../cx';
import { registeredSolidRuntime } from '../theme/runtime-slot';
import { heldPick } from './field-state';
import { keptRows } from './kept-rows';
import styles from './Radio.module.scss';

export interface RadioOption {
  /** What is posted, and what tells the picked option from the others: one option each. */
  value: string;
  /** Already-translated. */
  label: string;
  description?: string | undefined;
  disabled?: boolean | undefined;
}

export interface RadioProps {
  /** Already-translated group label, rendered as the <legend>. */
  legend: string;
  name: string;
  options: readonly RadioOption[];
  /** Picked when it changes; the reader's own pick stays until then. */
  value?: string | undefined;
  disabled?: boolean | undefined;
  required?: boolean | undefined;
  direction?: 'row' | 'column' | undefined;
  /**
   * `segmented` draws the options as one joined strip of buttons — still native radios, so arrows,
   * a form post and scripting off are the platform's. One prop, not a second component.
   */
  appearance?: 'default' | 'segmented' | undefined;
  class?: string | undefined;
  'aria-describedby'?: string | undefined;
  onChange?: JSX.EventHandlerUnion<HTMLInputElement, Event> | undefined;
}

/** An option where it stands now: the row reads it live, so a new label is no new radio. */
interface PlacedOption {
  readonly option: RadioOption;
  readonly index: number;
}

export function Radio(props: RadioProps): JSX.Element {
  const group = useId('radio');
  let fieldset: HTMLFieldSetElement | undefined;
  const held = heldPick(
    () => props.value,
    () => fieldset,
  );

  const row = (placed: () => PlacedOption): JSX.Element => {
    const option = (): RadioOption => placed().option;
    const id = (): string => `${group}-${placed().index}`;
    return (
      <label class={styles['row']} for={id()}>
        <input
          ref={(el: HTMLInputElement) => {
            el.addEventListener('change', () => held.pick(el.value));
          }}
          class={styles['input']}
          id={id()}
          type="radio"
          name={props.name}
          value={option().value}
          defaultChecked={held.first() === option().value}
          checked={held.now() === option().value}
          disabled={option().disabled === true}
          required={props.required === true}
          onChange={props.onChange}
        />
        <span aria-hidden="true" class={styles['dot']} />
        <span class={styles['text']}>
          <span class={styles['label']}>{option().label}</span>
          {option().description === undefined ? null : (
            <span class={styles['description']}>{option().description}</span>
          )}
        </span>
      </label>
    );
  };
  // A radio drawn again has lost the focus in the middle of the reader's arrow keys.
  const rt = registeredSolidRuntime();
  const rows =
    rt === null
      ? (placed: readonly PlacedOption[]) => placed.map((one) => row(() => one))
      : keptRows(rt, ({ option }: PlacedOption) => option.value, row);

  return (
    <fieldset
      ref={(el: HTMLFieldSetElement) => {
        fieldset = el;
      }}
      class={cx(
        styles['group'],
        props.appearance === 'segmented'
          ? styles['appearance-segmented']
          : styles[`direction-${props.direction ?? 'column'}`],
        props.class,
      )}
      disabled={props.disabled === true}
      aria-describedby={props['aria-describedby']}
    >
      <legend class={styles['legend']}>{props.legend}</legend>
      {rows(props.options.map((option, index) => ({ option, index })))}
    </fieldset>
  );
}
