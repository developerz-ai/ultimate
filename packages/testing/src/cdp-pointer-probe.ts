// One responsibility: the in-page half of `pointerClick` — the actionability wait. Scroll the
// target to the middle of the viewport, then hold until its rect is the same on two consecutive
// frames and `elementFromPoint` at its centre is the target or inside it, so the press lands where
// the target is NOW and on the target, not on whatever a late reflow or an overlay put there.

/** What the probe answers, by value: a point to press, no such element, or what never cleared. */
export type PointerProbe =
  | { readonly at: readonly [number, number] }
  | { readonly missing: true }
  | { readonly blocked: string };

/** Frames wait on `requestAnimationFrame`, and on a timer too: a hidden tab paints no frames. */
const SOURCE = `(async (selector, timeoutMs) => {
  const find = () => document.querySelector(selector);
  let el = find();
  if (!el) return { missing: true };
  const reveal = (node) => node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  reveal(el);
  // A scroll does nothing to a node with no layout box (display: none): it is repeated the first
  // time the node has one, unless a reveal has only just happened with it.
  let revealedBoxed = false;
  // The position a scroll was last aimed from while the target was fully offscreen: a layout shift
  // can push it out of view after the first sample, and one that cannot be scrolled to is not
  // scrolled at again from the same place.
  let offscreenAt = '';
  const vw = typeof innerWidth === 'number' ? innerWidth : Infinity;
  const vh = typeof innerHeight === 'number' ? innerHeight : Infinity;
  let justRevealed = true;
  const frame = () => new Promise((done) => {
    const timer = setTimeout(done, 50);
    requestAnimationFrame(() => { clearTimeout(timer); done(undefined); });
  });
  const describe = (node) => {
    if (!node) return 'nothing (the point is outside the viewport)';
    const id = node.id ? '#' + node.id : '';
    const cls = typeof node.className === 'string' && node.className.trim()
      ? '.' + node.className.trim().split(/\\s+/).join('.') : '';
    return '<' + node.localName + id + cls + '>';
  };
  const deadline = performance.now() + timeoutMs;
  let last = '';
  let why = 'its rect never held still for two frames';
  for (;;) {
    // The selector is resolved again every sample: a render that replaced the node leaves the old
    // one detached and still, and measuring it would time out beside a visible, stable target.
    const now = find();
    if (!now) {
      el = null;
      last = '';
      why = 'it left the page';
    } else {
      if (now !== el) {
        el = now;
        last = '';
        reveal(el);
        revealedBoxed = false;
        justRevealed = true;
      }
      const r = el.getBoundingClientRect();
      const boxed = r.width > 0 || r.height > 0;
      // Whenever the node loses its box, the next time it has one it is scrolled to again: it may
      // come back somewhere else (display: none, then shown below the fold).
      if (!boxed) revealedBoxed = false;
      if (boxed && !revealedBoxed) {
        revealedBoxed = true;
        if (!justRevealed) reveal(el);
      }
      justRevealed = false;
      if (boxed && (r.top + r.height <= 0 || r.top >= vh || r.left + r.width <= 0 || r.left >= vw)) {
        const where = [r.left, r.top, r.width, r.height].join();
        if (where !== offscreenAt) {
          offscreenAt = where;
          reveal(el);
          last = '';
        }
      }
      // A wrapped inline element is several boxes, and the centre of the box around them can be
      // empty space: each fragment's own centre is tried, the first that lands on the target wins.
      const pieces = typeof el.getClientRects === 'function'
        ? Array.from(el.getClientRects()).filter((p) => p.width > 0 || p.height > 0) : [];
      const fragments = pieces.length > 0 ? pieces : [r];
      const rect = [r.left, r.top, r.width, r.height]
        .concat(...fragments.map((p) => [p.left, p.top, p.width, p.height])).join();
      const still = rect === last;
      last = rect;
      if (!boxed) why = 'it has no layout box (display: none, or not yet rendered)';
      if (still && boxed) {
        // The part of each fragment on screen: a target taller than the window has its centre
        // below it, and only what shows can be pressed. None on screen keeps the whole fragment,
        // so the answer still names the point as outside the viewport.
        const shown = fragments.map((p) => {
          const left = Math.max(p.left, 0);
          const top = Math.max(p.top, 0);
          const right = Math.min(p.left + p.width, vw);
          const bottom = Math.min(p.top + p.height, vh);
          return right > left && bottom > top
            ? { left, top, width: right - left, height: bottom - top } : null;
        }).filter(Boolean);
        let covering;
        for (const part of shown.length > 0 ? shown : fragments) {
          const x = part.left + part.width / 2;
          const y = part.top + part.height / 2;
          const top = document.elementFromPoint(x, y);
          if (top && (top === el || el.contains(top))) return { at: [x, y] };
          if (covering === undefined) covering = top;
        }
        why = 'covered by ' + describe(covering);
      }
    }
    if (performance.now() >= deadline) return { blocked: why };
    await frame();
  }
})`;

/** The expression `Runtime.evaluate` runs; `awaitPromise` settles it. */
export const pointerProbe = (selector: string, timeoutMs: number): string =>
  `${SOURCE}(${JSON.stringify(selector)}, ${String(timeoutMs)})`;
