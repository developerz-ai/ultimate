// The page's open layers, the innermost last: one Escape closes one of them. `Popover` and `Menu`
// close by it here. `Dialog` and `Drawer` leave it to the browser, and say only that while they are
// open it is not the one beneath's. Which of them a key can be for is `modal-over.ts`'s. Every island bundles its own copy of this module, so the stack
// lives on the document under one `Symbol.for` key, as `use-hotkeys.ts` does.

import { isComposingKey } from '../composing-key';
import { keyReaches } from '../modal-over';

const SLOT: unique symbol = Symbol.for('ultimate.layers');

/** `root` is where it stands; a `<dialog>` has none here, the browser knows where that is. */
interface Layer {
  readonly root?: () => Element | undefined;
}
type LayerHost = Document & { [SLOT]?: Layer[] };

/**
 * Puts `layer` on top of the stack; the answer takes it off, wherever it stands by then. Inert with
 * no document, as the effect that calls it is under a harness that has none.
 */
export function holdLayer(layer: Layer = {}): () => void {
  if (typeof document === 'undefined') return () => undefined;
  const host = document as LayerHost;
  host[SLOT] = [...(host[SLOT] ?? []), layer];
  return () => {
    host[SLOT] = (host[SLOT] ?? []).filter((held) => held !== layer);
  };
}

/**
 * A popover the BROWSER holds open in the layer and answers Escape for: `NativePopover`, a `Menu` of
 * links. Beside the layer it counts while `at`, where the key was pressed, is in it: a tip opened
 * from here. One around both is the farther one. `:is()` takes a selector it does not know for one
 * that matches nothing, where a plain one is a `SyntaxError`.
 */
const popoverIn = (root: Element | undefined, at: Node | null): boolean =>
  root !== undefined &&
  Array.from(document.querySelectorAll?.(':is(:popover-open)') ?? []).some(
    (el) => root.contains(el) || (el.contains(at) && !el.contains(root)),
  );

/**
 * `holdLayer` for a layer that Escape closes: call it from the effect that runs on open, with the
 * element the layer lives in, its trigger included.
 *
 * An Escape is closed on once: it is cancelled (or it is the platform's close request too, and the
 * `<dialog>` around closes on the same press), and a cancelled one is somebody's already — a
 * `SearchableSelect` that shut its list, a `CommandPalette`.
 */
export function openLayer(root: () => Element | undefined, close: () => void): () => void {
  const layer: Layer = { root };
  const letGo = holdLayer(layer);
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event)) return;
    const reaches = keyReaches(event);
    const top = (document as LayerHost)[SLOT]?.findLast((held) => reaches(held.root?.()));
    if (top !== layer || popoverIn(root(), event.target as Node | null)) return;
    event.preventDefault();
    close();
  };
  document.addEventListener('keydown', onKeyDown);
  return () => {
    letGo();
    document.removeEventListener('keydown', onKeyDown);
  };
}
