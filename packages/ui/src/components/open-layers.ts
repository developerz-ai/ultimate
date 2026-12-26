// The page's open layers, the innermost last: one Escape closes one of them. `Popover` and `Menu`
// close by it here. `Dialog` and `Drawer` leave it to the browser, and say only that while they are
// open it is not the one beneath's. Which of them a key can be for is `modal-over.ts`'s. Every island
// bundles its own copy of this module, so the stack lives on the document under one `Symbol.for`
// key, as `use-hotkeys.ts` does.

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
 * `holdLayer` for a layer that Escape closes: call it from the effect that runs on open, with the
 * element the layer lives in, its trigger included.
 *
 * An Escape is closed on once: it is cancelled (or it is the platform's close request too, and the
 * `<dialog>` around closes on the same press), and a cancelled one is somebody's already — a
 * `SearchableSelect` that shut its list, a `CommandPalette`.
 *
 * A native popover opened after the layer is over it, wherever it stands and wherever the focus is,
 * and the browser closes it on the press: `NativePopover`, a `Menu` of links, an app's own. One that
 * was open before is beneath: a phone's navigation, with a menu open in it.
 */
export function openLayer(root: () => Element | undefined, close: () => void): () => void {
  const layer: Layer = { root };
  const letGo = holdLayer(layer);
  const over = new Set<HTMLElement>();
  // `beforetoggle`, not `toggle`: it comes as the popover opens, not a task later.
  const onToggle = (event: Event): void => {
    if ((event as ToggleEvent).newState === 'open') over.add(event.target as HTMLElement);
  };
  /** Open still, and closed by an Escape: a `popover="manual"`, where a toast may stand, is not. */
  const covers = (popover: HTMLElement): boolean =>
    popover.popover !== 'manual' && popover.matches(':popover-open');
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event)) return;
    const reaches = keyReaches(event);
    const top = (document as LayerHost)[SLOT]?.findLast((held) => reaches(held.root?.()));
    if (top !== layer || [...over].some(covers)) return;
    event.preventDefault();
    close();
  };
  document.addEventListener('keydown', onKeyDown);
  // Captured: it does not bubble.
  document.addEventListener('beforetoggle', onToggle, true);
  return () => {
    letGo();
    document.removeEventListener('beforetoggle', onToggle, true);
    document.removeEventListener('keydown', onKeyDown);
  };
}
