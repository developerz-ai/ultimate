// The press outside an open layer that closes it — Popover's and Menu's one rule. Solid 2 runs an
// effect BETWEEN a real click's listeners, so a document listener attached by the effect that
// opened the layer still sees the event that opened it; only a real browser's click shows it.

/**
 * Listens for a press outside `root` and calls `close` once per press; the returned function stops
 * listening. Call it from the effect that runs on open. Two presses are never outside: the event
 * being dispatched while it attaches (the one that opened the layer), and any whose composed path
 * crosses `root` — a press in a shadow root or a portal the layer owns as well as its own DOM.
 */
export function listenOutsidePress(root: () => Element | undefined, close: () => void): () => void {
  const opening = (globalThis as { event?: Event | undefined }).event;
  const onPointerDown = (event: Event): void => {
    if (event === opening) return;
    const element = root();
    if (element === undefined) return;
    // The path first: a target retargeted out of a shadow root is the host, never the node pressed.
    if (event.composedPath?.().includes(element) === true) return;
    if (element.contains(event.target as Node | null)) return;
    close();
  };
  document.addEventListener('pointerdown', onPointerDown, true);
  return () => document.removeEventListener('pointerdown', onPointerDown, true);
}
