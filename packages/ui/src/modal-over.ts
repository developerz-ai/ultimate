// Whether a modal nobody announced stands over an open layer: a `ConfirmDialog`, an app's own
// `showModal()`, the router's page in a dialog. While one does, the keys are its own.

/** Or the router's (`use-hotkeys.ts`). `:is()`: an engine without `:modal` refuses a bare list. */
const MODAL = ':is(dialog:modal, dialog[open][aria-modal="true"])';

/** `?.()`: a document that is no browser's (a test's) has no query. */
const modals = (): readonly Element[] => Array.from(document.querySelectorAll?.(MODAL) ?? []);

/**
 * Call as the layer opens; ask the answer at a key. A modal opened SINCE is over the layer wherever
 * it stands in the document. One open before is beneath it, and one around it holds it.
 */
export function modalOver(): (layer: Element | undefined) => boolean {
  const before = modals();
  return (layer) =>
    modals().some((el) => !before.includes(el) && (layer === undefined || !el.contains(layer)));
}
