// The native half of `Dialog` and `Drawer`: one modal `<dialog>` open while its owner's `open` is.
// The browser closes it in ways nobody can refuse, so those closes ask the owner too; a `cancel`
// the page cannot refuse asks in the event itself, and the `close` that follows asks no more. A
// dialog still wanted open is shown again with the focus it held.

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
  /** A `cancel` no page can refuse has asked the owner already: the `close` after it asks no more. */
  let told = false;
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
        told = false;
        if (held !== null && dialog.contains(held)) (held as HTMLElement).focus();
      }
      if (!isOpen && dialog.open) dialog.close();
      held = null;
    },
  );

  return {
    onCancel: (event) => {
      // A file input fires `cancel` too when its picker is dismissed, and that one bubbles.
      // Gone, the disposal is done: a gone component has no owner to ask, cancelable or not.
      if (gone || event.target !== input.element()) return;
      // Chrome lets a page refuse one Escape per interaction: the next `cancel` cannot be refused.
      // The owner is asked here, not on the native `close` a task later: by then keystrokes typed
      // "into the gap" land on nobody. The `close` that follows is then a request to an owner
      // already asked, so it asks no more.
      if (event.cancelable === false) {
        held = document.activeElement;
        // No longer open to be closed: nothing left to tell.
        if (!rt.untrack(open)) return;
        told = true;
        input.close();
        return;
      }
      event.preventDefault();
      input.close();
    },
    onClose: (event) => {
      const dialog = input.element();
      // Gone, open again already, or closed because the owner said so: nothing was taken from anyone.
      if (gone || event.target !== dialog || dialog?.open === true || !rt.untrack(open)) return;
      // The non-cancelable `cancel` above asked for this exact dismissal: asking twice is noise,
      // but a refusing owner's reopen is still owed, so the count moves either way.
      if (!told) input.close();
      setClosed((count) => count + 1);
    },
  };
}
