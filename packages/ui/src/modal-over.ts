// Whose a key is: a key is for what stands in the modal it was pressed in. A `ConfirmDialog`, an app's
// own `showModal()` and the router's page in a dialog tell no layer that they opened, so the page is
// asked, at each key: a dialog may close and open again while a layer beneath it stays.

/** Or the router's (`use-hotkeys.ts`). `:is()`: an engine without `:modal` refuses a bare list. */
const MODAL = ':is(dialog:modal, dialog[open][aria-modal="true"])';

/**
 * Whether `event`, a key, is for a layer: with no modal open for any, else for one in the innermost
 * modal around the focus. The focus is nowhere after a press on plain text: then in the modal on top,
 * and where nothing says which that is, in any that has no other open inside it.
 */
export function keyReaches(event: Event): (layer: Element | undefined) => boolean {
  // `?.()`: a document that is no browser's (a test's) has no query.
  const open: readonly Element[] = Array.from(document.querySelectorAll?.(MODAL) ?? []);
  const target = (event.target as Node | null | undefined) ?? null;
  // In document order, so the last one around the focus is the innermost.
  const at =
    open.findLast((modal) => modal.contains(target)) ??
    // Its backdrop is over the page's corner, and to a pointer a backdrop is its dialog.
    (open.length > 1 ? document.elementFromPoint?.(0, 0)?.closest(MODAL) : undefined);
  const reached =
    at == null
      ? open.filter((modal) => !open.some((other) => other !== modal && modal.contains(other)))
      : [at];
  return (layer) =>
    open.length === 0 || (layer !== undefined && reached.some((modal) => modal.contains(layer)));
}
