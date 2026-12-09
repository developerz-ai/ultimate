// Non-modal anchored panel, controlled: it needs a hydrated island. `NativePopover` is the
// scriptless one, for a panel whose content is no client state. Positioning is CSS-only (a
// relatively positioned anchor plus logical insets and auto-margin centring), so there is no
// measure/reflow loop and the panel mirrors under `dir="rtl"` — `rtl-sheets.test.ts` holds that.

import type { JSX } from '@solidjs/web';
import { focusTrap, useId } from '../a11y';
import { cx } from '../cx';
import { solid } from '../theme/solid-adapter';
import styles from './Popover.module.scss';

export type Placement = 'block-end' | 'block-start' | 'inline-end' | 'inline-start';

export interface PopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * The anchor. Wire its onClick to `onOpenChange` in the caller. `aria-controls` is present only
   * while the panel is mounted: an IDREF to an element not in the document names nothing.
   */
  trigger: (control: {
    id: string;
    'aria-expanded': boolean;
    'aria-controls': string | undefined;
  }) => JSX.Element;
  children: JSX.Element;
  /** Already-translated accessible name for the panel. */
  label: string;
  placement?: Placement | undefined;
  align?: 'start' | 'center' | 'end' | undefined;
  class?: string | undefined;
}

export function Popover(props: PopoverProps): JSX.Element {
  const rt = solid();
  const panelId = useId('popover');
  const triggerId = `${panelId}-trigger`;
  let root: HTMLDivElement | undefined;
  let panel: HTMLDivElement | undefined;

  rt.createEffect(
    () => props.open,
    (open) => {
      if (!open || typeof document === 'undefined') return;
      const onPointerDown = (event: Event): void => {
        if (root !== undefined && !root.contains(event.target as Node)) props.onOpenChange(false);
      };
      // Cancelled, so the press is this layer's alone: an Escape nobody cancelled is also the
      // platform's close request, and a `<dialog>` holding this overlay closed on the same press.
      const onKeyDown = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        props.onOpenChange(false);
      };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown);
      // Closing unmounts the panel with focus inside it, which drops focus to <body> and makes the
      // next Tab restart at the top of the document. The trap moves focus into the panel on open and
      // hands it back to the trigger on close.
      const trap = panel === undefined ? undefined : focusTrap(panel);
      trap?.activate();
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown);
        trap?.release();
      };
    },
  );

  return (
    <div
      class={cx(styles['anchor'], props.class)}
      ref={(el: HTMLDivElement) => {
        root = el;
      }}
    >
      {/*
        Getters, so the trigger is built ONCE: a snapshot of `props.open` read here made every open
        and close rebuild the trigger, and the node the trap hands focus back to on close was the
        one just thrown away — focus landed on <body>. Read inside the trigger's own attributes,
        `open` updates those attributes and nothing else.
      */}
      {props.trigger({
        id: triggerId,
        get 'aria-expanded'() {
          return props.open;
        },
        get 'aria-controls'() {
          return props.open ? panelId : undefined;
        },
      })}
      {props.open ? (
        <div
          ref={(el: HTMLDivElement) => {
            panel = el;
          }}
          id={panelId}
          role="dialog"
          aria-label={props.label}
          class={cx(
            styles['panel'],
            styles[`placement-${props.placement ?? 'block-end'}`],
            styles[`align-${props.align ?? 'start'}`],
          )}
        >
          {props.children}
        </div>
      ) : null}
    </div>
  );
}
