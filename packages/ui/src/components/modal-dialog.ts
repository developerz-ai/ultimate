// The native half of `Dialog` and `Drawer`: one modal `<dialog>` that is open while its owner's
// `open` is. The browser closes it by itself in ways nobody can refuse, so a close it made is a
// request too: the owner is asked, and a dialog still wanted open is shown again.

import { solid } from '../theme/solid-adapter';
import { holdLayer } from './open-layers';

export interface ModalDialogInput {
  readonly element: () => HTMLDialogElement | undefined;
  readonly open: () => boolean;
  /** Asks the owner to set `open` to false. It may refuse. */
  readonly close: () => void;
  /** Runs before each opening, and not when a refused close shows the dialog again. */
  readonly opening?: (() => void) | undefined;
}

export interface ModalDialogHandlers {
  readonly onCancel: (event: Event) => void;
  readonly onClose: (event: Event) => void;
}

export function modalDialog(input: ModalDialogInput): ModalDialogHandlers {
  const rt = solid();
  // A memo: an effect runs again whenever what `open` READS is written, the same answer included.
  const open = rt.createMemo(() => input.open());
  /** Closes the browser made, counted: what shows the dialog again. */
  const [closed, setClosed] = rt.createSignal(0);
  /** What had focus when the browser closed it: `showModal()` would start at the top again. */
  let held: Element | null = null;
  /** Taken off the page. Its `close` may still be on the way, and `open` says what it said last. */
  let gone = false;
  rt.onCleanup(() => {
    gone = true;
  });

  rt.createEffect(open, (isOpen) => {
    if (!isOpen) return;
    input.opening?.();
    return holdLayer();
  });
  rt.createEffect(
    () => ({ isOpen: open(), closed: closed() }),
    ({ isOpen }) => {
      const dialog = input.element();
      if (dialog === undefined) return;
      if (isOpen && !dialog.open) {
        dialog.showModal();
        if (held !== null && dialog.contains(held)) (held as HTMLElement).focus();
      }
      if (!isOpen && dialog.open) dialog.close();
      held = null;
    },
  );

  return {
    onCancel: (event) => {
      // A file input fires `cancel` too when its picker is dismissed, and that one bubbles.
      if (event.target !== input.element()) return;
      // Chrome lets a page refuse one Escape per interaction: the next `cancel` is a notice, and
      // the native `close` below follows it, asking the owner then.
      if (event.cancelable === false) {
        held = document.activeElement;
        return;
      }
      event.preventDefault();
      input.close();
    },
    onClose: (event) => {
      const dialog = input.element();
      // Gone, open again already, or closed because the owner said so: nothing was taken from anyone.
      if (gone || event.target !== dialog || dialog?.open === true || !rt.untrack(open)) return;
      input.close();
      setClosed((count) => count + 1);
    },
  };
}
