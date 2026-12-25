// Where a stack of toasts rests: clear of the bars that already stand at its edge of the window.
// At the lower edge that is the phone's bottom bar, and a selection's bar on top of it, as high as
// its buttons wrap, until the end of the page takes it off the edge again. At the upper one it is
// the sticky header. So it is measured, and only while a toast is shown.

/** The window edge a stack is placed at. */
export type ToastEdge = 'start' | 'end';

/** What a stack must not cover: `AppShell`'s header and bottom bar, and `BulkBar`, carry it. */
const EDGE_BARS = '[data-edge-bar]';

/** A bar's two block edges, in CSS pixels from the window edge the stack is placed at. */
export interface EdgeBar {
  readonly near: number;
  readonly far: number;
}

/**
 * How far from its edge a stack of `height` rests so that it covers none of `bars`: in the first
 * gap that holds it. `0`, the edge itself, when the window has none.
 */
export function restingDistance(
  bars: readonly EdgeBar[],
  windowHeight: number,
  height: number,
): number {
  let from = 0;
  for (const bar of [...bars].sort((a, b) => a.near - b.near)) {
    // Drawn at no size (a bar for phones on a wide window), or already behind the one before.
    if (bar.far <= bar.near || bar.far <= from) continue;
    if (bar.near - from >= height) break;
    from = bar.far;
  }
  return from + height <= windowHeight ? from : 0;
}

/** Keeps `region` there while it holds a toast, through scrolls and resizes. Answers the stop. */
export function restOnBars(region: HTMLElement, edge: ToastEdge): () => void {
  // No observer, no measuring: the region stays at the edge itself.
  if (typeof ResizeObserver !== 'function') return () => {};
  const place = (): void => {
    if (region.querySelector('li') === null) return;
    const bars = [...document.querySelectorAll(EDGE_BARS)];
    // A bar that wraps, or fills in its count, grows without a scroll.
    for (const bar of bars) sizes.observe(bar);
    const height = document.documentElement.clientHeight;
    const rests = restingDistance(
      bars.map((bar) => {
        const { top, bottom } = bar.getBoundingClientRect();
        return edge === 'start'
          ? { near: top, far: bottom }
          : { near: height - bottom, far: height - top };
      }),
      height,
      region.getBoundingClientRect().height,
    );
    region.style.setProperty('--toast-rests', `${String(rests)}px`);
  };
  // The region's own size changes with every toast that comes and goes.
  const sizes = new ResizeObserver(place);
  sizes.observe(region);
  const heard = { capture: true, passive: true };
  addEventListener('scroll', place, heard);
  addEventListener('resize', place, heard);
  return () => {
    sizes.disconnect();
    removeEventListener('scroll', place, heard);
    removeEventListener('resize', place, heard);
  };
}
