// A panel under a button, with no script: the platform `popover`. The button names the panel with
// `popovertarget`; the browser holds the open state, the top layer, Esc and light dismiss, so it
// costs a page no island and works with scripting off. For chrome every page carries (a switcher,
// an account menu). `Popover` is the controlled one: use it when the panel's content is client state.

import type { JSX } from 'solid-js';
import { useId } from '../a11y';
import { cx } from '../cx';
import styles from './NativePopover.module.scss';

export interface NativePopoverProps {
  /** What the button shows. Text in it is the button's name. */
  trigger: JSX.Element;
  /** Already-translated button name, for a trigger with no text of its own (an avatar, a glyph). */
  triggerLabel?: string | undefined;
  /** Already-translated accessible name for the open panel. */
  label: string;
  children: JSX.Element;
  /** The panel's id, unique in the document. Generated when left out. */
  id?: string | undefined;
  /** Which inline edge of the button the panel lines up with, where the engine can anchor it. */
  align?: 'start' | 'end' | undefined;
  class?: string | undefined;
}

export function NativePopover(props: NativePopoverProps): JSX.Element {
  const panelId = props.id ?? useId('popover');
  return (
    <span class={cx(styles['anchor'], props.class)}>
      <button
        type="button"
        class={styles['trigger']}
        popovertarget={panelId}
        aria-label={props.triggerLabel}
      >
        {props.trigger}
      </button>
      <div
        id={panelId}
        popover="auto"
        role="dialog"
        aria-label={props.label}
        class={cx(styles['panel'], styles[`align-${props.align ?? 'start'}`])}
      >
        {props.children}
      </div>
    </span>
  );
}
