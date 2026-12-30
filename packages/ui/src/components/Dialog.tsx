// Modal built on native <dialog>: the platform gives us the top layer, the backdrop, inert
// background content, and Escape-to-close for free. We add the labelled heading and the close
// affordance. Body scroll locking is one CSS rule in `tokens/reset.scss` (`html:has(dialog:modal)`)
// rather than anything here, so it covers Drawer too and cannot leak when a close path throws.

import type { JSX } from '@solidjs/web';
import { useId } from '../a11y';
import { cx } from '../cx';
import { UI_KEYS } from '../i18n-keys';
import { useUi } from '../theme/context';
import styles from './Dialog.module.scss';
import { IconButton } from './IconButton';
import { modalDialog } from './modal-dialog';
import { slotOnce } from './slot-once';

export interface DialogProps {
  open: boolean;
  /** Already-translated title. Becomes the dialog's accessible name. */
  title: string;
  children: JSX.Element;
  footer?: JSX.Element | undefined;
  onClose: () => void;
  size?: 'sm' | 'md' | 'lg' | 'full' | undefined;
  /** Clicking the backdrop closes. Turn off for destructive confirmations. */
  dismissOnBackdrop?: boolean | undefined;
  class?: string | undefined;
}

export function Dialog(props: DialogProps): JSX.Element {
  const footer = slotOnce(() => props.footer);
  const ui = useUi();
  const titleId = useId('dialog-title');
  let element: HTMLDialogElement | undefined;
  // Where the press STARTED. A drag-select begun in the panel and released over the backdrop
  // fires `click` on the <dialog> itself, and closed the dialog mid-selection.
  let pressedBackdrop = false;

  const modal = modalDialog({
    element: () => element,
    open: () => props.open,
    close: () => props.onClose(),
  });

  return (
    // The backdrop's keyboard equivalent is Esc, which <dialog> raises as `cancel`, and
    // `modal.onCancel` closes on it.
    // biome-ignore lint/a11y/useKeyWithClickEvents: Esc closes through onCancel
    <dialog
      ref={(el: HTMLDialogElement) => {
        element = el;
      }}
      class={cx(styles['dialog'], styles[`size-${props.size ?? 'md'}`], props.class)}
      aria-labelledby={titleId}
      onCancel={modal.onCancel}
      onClose={modal.onClose}
      onPointerDown={(event) => {
        pressedBackdrop = event.target === element;
      }}
      onClick={(event) => {
        // A click on the backdrop lands on the <dialog> itself, never a child — and so must the
        // press that began it, or this is the end of a drag that started in the panel.
        const dismiss = pressedBackdrop && event.target === element;
        pressedBackdrop = false;
        if (props.dismissOnBackdrop !== false && dismiss) props.onClose();
      }}
    >
      <div class={styles['panel']}>
        <header class={styles['header']}>
          <h2 class={styles['title']} id={titleId}>
            {props.title}
          </h2>
          <IconButton label={ui.t(UI_KEYS.close)} size="sm" onClick={() => props.onClose()}>
            <span aria-hidden="true">×</span>
          </IconButton>
        </header>
        <div class={styles['body']}>{props.children}</div>
        {footer() === undefined ? null : <footer class={styles['footer']}>{footer()}</footer>}
      </div>
    </dialog>
  );
}
