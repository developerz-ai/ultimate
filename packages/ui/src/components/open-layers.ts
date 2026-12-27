// The page's open layers, the innermost last: one Escape closes one. `Popover` and `Menu` close by it
// here; `Dialog` and `Drawer` leave it to the browser and only say that it is not the one beneath's.
// Which of them a key can be for is `modal-over.ts`'s. Every island bundles its own copy, so the
// stack lives on the document under one `Symbol.for` key, as `use-hotkeys.ts` does.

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
 * The browser closes a native popover on the press itself: `NativePopover`, a `Menu` of links, an
 * app's own. The layer yields to an open one that opened after it, wherever the focus is, or that
 * holds the key's target; never to one that holds the layer (a phone's navigation, with a menu open
 * in it), nor to a `popover="manual"`, which no Escape closes. Which are open the page is asked.
 */
export function openLayer(root: () => Element | undefined, close: () => void): () => void {
  const layer: Layer = { root };
  const letGo = holdLayer(layer);
  /** Opened or closed since the layer: open now, it opened after it. Weak: it keeps no element. */
  const later = new WeakSet<EventTarget>();
  const onToggle = (event: Event): void => {
    if (event.target !== null) later.add(event.target);
  };
  const yields = (at: Node | null): boolean =>
    // `:is()`: a plain selector an engine does not know is a `SyntaxError`, not an empty answer.
    Array.from(document.querySelectorAll?.<HTMLElement>(':is(:popover-open)') ?? []).some(
      (open) =>
        open.popover !== 'manual' &&
        !open.contains(root() ?? null) &&
        (later.has(open) || open.contains(at)),
    );
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event)) return;
    const reaches = keyReaches(event);
    const top = (document as LayerHost)[SLOT]?.findLast((held) => reaches(held.root?.()));
    if (top !== layer || yields(event.target as Node | null)) return;
    event.preventDefault();
    close();
  };
  document.addEventListener('keydown', onKeyDown);
  // Captured: it does not bubble. And not `toggle`, which comes a task after the popover opened.
  document.addEventListener('beforetoggle', onToggle, true);
  return () => {
    letGo();
    document.removeEventListener('beforetoggle', onToggle, true);
    document.removeEventListener('keydown', onKeyDown);
  };
}
