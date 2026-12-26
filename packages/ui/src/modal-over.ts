// Whether a modal stands over an open layer that knows nothing of it: a `ConfirmDialog`, an app's own
// `showModal()`, the router's page in a dialog. While one does, the keys are its own.

/** Or the router's (`use-hotkeys.ts`). `:is()`: an engine without `:modal` refuses a bare list. */
const MODAL = ':is(dialog:modal, dialog[open][aria-modal="true"])';

/**
 * Asked at a key, of the page as it is then: what was open when the layer opened says nothing, a
 * dialog may be closed and opened again. A layer in no modal is under every one. A layer IN one is
 * under those opened from there, inside that modal, and under the one the key was pressed in; any
 * other is the page's from before, beneath them both.
 */
export function underModal(layer: Element | undefined, event: Event): boolean {
  // `?.()`: a document that is no browser's (a test's) has no query.
  const open: readonly Element[] = Array.from(document.querySelectorAll?.(MODAL) ?? []);
  const holds = (modal: Element): boolean => layer !== undefined && modal.contains(layer);
  const around = open.filter(holds);
  return open.some(
    (modal) =>
      !holds(modal) &&
      (around.length === 0 ||
        around.some((outer) => outer.contains(modal)) ||
        modal.contains((event.target as Node | null | undefined) ?? null)),
  );
}
