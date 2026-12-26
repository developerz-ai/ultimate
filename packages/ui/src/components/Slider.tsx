// A bounded number: a native `<input type="range">` with its label and an `<output>` bound to it.
// The platform owns the thumb, the keyboard and the touch; the paint is tokens (`accent-color`).
// No thumb script — a kit without one sends an agent to a div. Rules: `slider-view.ts`.

import type { JSX } from '@solidjs/web';
import { useId } from '../a11y';
import { cx } from '../cx';
import { solid } from '../theme/solid-adapter';
import { onFormReset } from './field-state';
import styles from './Slider.module.scss';
import { sliderNumbers } from './slider-view';

export interface SliderProps {
  name: string;
  /** Already-translated visible label. */
  label: string;
  id?: string | undefined;
  min?: number | undefined;
  max?: number | undefined;
  step?: number | undefined;
  /** Written when it changes; where the thumb was moved to stays until then. */
  value?: number | undefined;
  /** The output's text and the control's `aria-valuetext`, in the caller's locale and unit. */
  format?: ((value: number) => string) | undefined;
  disabled?: boolean | undefined;
  'aria-describedby'?: string | undefined;
  onInput?: ((value: number) => void) | undefined;
  class?: string | undefined;
}

export function Slider(props: SliderProps): JSX.Element {
  const rt = solid();
  const fallbackId = useId('slider');
  const id = (): string => props.id ?? fallbackId;
  const numbers = () =>
    sliderNumbers({ min: props.min, max: props.max, step: props.step, value: props.value });
  const first = rt.untrack(() => numbers().value);
  const [value, setValue] = rt.createSignal(first, { ownedWrite: true });
  let input: HTMLInputElement | undefined;
  // A changed `value` moves the thumb. New bounds do not, but the browser clamps to them: the
  // output says where the thumb ended up, not where it was asked to go.
  rt.createEffect(
    () => ({ given: props.value, numbers: numbers() }),
    (next, last) => {
      if (input === undefined || last === undefined) return;
      if (next.given !== last.given) input.value = String(next.numbers.value);
      setValue(Number(input.value));
    },
  );
  // The thumb's own answer: the first value may lie outside the bounds of now.
  onFormReset(
    rt,
    () => input,
    () => () => setValue(Number(input?.value)),
  );
  const text = (): string => (props.format === undefined ? String(value()) : props.format(value()));

  return (
    <div class={cx(styles['slider'], props.class)}>
      <div class={styles['head']}>
        <label class={styles['label']} for={id()}>
          {props.label}
        </label>
        <output class={styles['output']} for={id()}>
          {text()}
        </output>
      </div>
      <input
        ref={(el: HTMLInputElement) => {
          input = el;
        }}
        class={styles['input']}
        type="range"
        id={id()}
        name={props.name}
        min={numbers().min}
        max={numbers().max}
        step={numbers().step}
        defaultValue={first}
        disabled={props.disabled === true}
        aria-valuetext={props.format === undefined ? undefined : text()}
        aria-describedby={props['aria-describedby']}
        onInput={(event: InputEvent) => {
          const next = Number((event.currentTarget as HTMLInputElement).value);
          setValue(next);
          props.onInput?.(next);
        }}
      />
    </div>
  );
}
