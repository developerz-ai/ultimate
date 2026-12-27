// The one way to render a toast queue: the store's VISIBLE slice, inside the region that owns the
// live semantics. The half that was missing — `Toast` and `ToastRegion` shipped with no store, so
// every app wrote its own queue, its own dwell and its own pause rules.
//
// Toasts over the cap are not drawn and not counted on screen: they are still queued, and their
// dwell has not started. A "+3 more" badge would be a message about messages, in a corner the
// reader is already being asked to look away to.

import type { JSX } from '@solidjs/web';
import type { Politeness } from '../a11y';
import { cx } from '../cx';
import { solid } from '../theme/solid-adapter';
import { restOnBars } from '../toast/edge-bars';
import { type ToastItem, visibleToasts } from '../toast/toast-state';
import type { ToastStore } from '../toast/toast-store';
import { useToasts } from '../toast/use-toasts';
import buttonStyles from './Button.module.scss';
import { buttonClassKeys } from './button-classes';
import { keyedRows } from './data-table-rows';
import { ownedRef } from './owned-ref';
import { Toast, type ToastPlacement, ToastRegion } from './Toast';
import { thunk } from './thunk';

export interface ToasterProps {
  /** The queue. One per app — `toastStore()` in the island that mounts this. */
  store: ToastStore;
  /** Already-translated landmark name, e.g. "Notifications". */
  label: string;
  politeness?: Politeness | undefined;
  placement?: ToastPlacement | undefined;
  /** Already-translated; falls back to the `ui.dismiss` catalog key. */
  dismissLabel?: string | undefined;
  class?: string | undefined;
}

export function Toaster(props: ToasterProps): JSX.Element {
  const rt = solid();
  const queue = useToasts(props.store);

  /**
   * One undo-shaped control, or nothing. A toast never carries the only affordance for an action:
   * it disappears on a timer, and a keyboard user who was typing when it arrived never reached it.
   * Taking the undo also dismisses — the offer has been answered.
   *
   * Button's look on a native element, never `<Button>`: this region is in an app's frame, and the
   * component brings its spinner to every page for a control most toasts do not have.
   */
  const actionSlot = (item: ToastItem, id: string): JSX.Element => {
    const action = item.action;
    if (action === undefined) return null;
    const look = buttonClassKeys({ size: 'sm', variant: 'ghost', tone: item.tone });
    return (
      <button
        type="button"
        class={cx(...look.map((key) => buttonStyles[key]))}
        onClick={() => {
          action.onAction();
          props.store.dismiss(id);
        }}
      >
        <span class={buttonStyles['label']}>{action.label}</span>
      </button>
    );
  };

  // One node per toast id, built once in the body: a publish that adds toast B leaves toast A's
  // <li> where it was, so the live region reads only B (`aria-atomic="false"`) and a keyboard user
  // on A's Undo keeps their focus. A plain `.map` rebuilt every visible <li> on every arrival.
  const toastNodes = keyedRows<ToastItem, JSX.Element>(
    rt,
    (item) => item.id,
    (item, id) => (
      <Toast
        title={item().title}
        tone={item().tone}
        dismissLabel={props.dismissLabel}
        action={actionSlot(item(), id)}
        onDismiss={() => props.store.dismiss(id)}
      >
        {item().message}
      </Toast>
    ),
  );

  // Read once: a stack does not change its edge while it is on the screen.
  const edge = props.placement === 'block-start-inline-end' ? 'start' : 'end';
  const rest = ownedRef(rt, (region: HTMLElement, cleanup) => cleanup(restOnBars(region, edge)));

  return (
    <ToastRegion
      ref={rest}
      label={props.label}
      politeness={props.politeness}
      placement={props.placement}
      class={props.class}
      onHold={(reason) => props.store.hold(reason)}
      onRelease={(reason) => props.store.release(reason)}
    >
      {thunk(() => toastNodes(visibleToasts(queue())))}
    </ToastRegion>
  );
}
