// A panel under a button with no script: the platform `popover`, opened by `popovertarget`, closed
// by the browser on Esc and a press outside, so it costs a page no island (a switcher, an account
// menu). `Popover` is the controlled one, for a panel whose content is client state. An engine with
// no popovers shows the panel in flow, always open: its content stays reachable.

import type { JSX } from '@solidjs/web';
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
      {/*
        `autofocus` with `tabindex="-1"`: the browser's popover focusing steps move focus to the
        panel when it opens, so the next Tab starts inside it even when it holds only text.
      */}
      <div
        id={panelId}
        popover="auto"
        tabindex={-1}
        autofocus
        role="dialog"
        aria-label={props.label}
        class={cx(styles['panel'], styles[`align-${props.align ?? 'start'}`])}
      >
        {props.children}
      </div>
    </span>
  );
}
