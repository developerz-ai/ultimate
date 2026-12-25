// Letting go of mounted islands: the one protocol for calling what each island's `mount` returned.
// The client router uses it when it swaps a page or closes a modal; an island that replaces markup
// holding OTHER islands (a live list redrawing rows whose menus are islands) uses it on the nodes
// it drops, through `@ultimat3/render/client`. Nothing else may read `el.__x`.

/** What `hydrate.ts`'s runtime leaves on an island root: the boot promise, and `1` for a chunk that never arrived. */
interface IslandElement extends Element {
  __x?: Promise<unknown>;
  __r?: number;
}

const ISLAND_ATTRIBUTE = 'data-x-island';

/**
 * Islands this module already let go of. A disposer runs ONCE: a second call over the same subtree
 * (an island that released its rows, then the router swapping the page they were on) would
 * otherwise schedule each `mount`'s return twice, and count as a boot the resolved promise the
 * first call left on an island that never started. Weak, so a dropped element is not kept alive.
 */
const released = new WeakSet<Element>();

/**
 * A disposer that threw, handed to the platform's `reportError`: it reaches `window`'s `error`
 * listeners (the client-errors script among them) as an uncaught error would, once, and the
 * router's swap carries on. Re-thrown where the platform has none, so it is never swallowed.
 */
function reportDisposeFailure(error: unknown): void {
  if (typeof globalThis.reportError !== 'function') throw error;
  globalThis.reportError(error);
}

/**
 * Disposes every island mounted under `root` — `root` itself included when it is an island's
 * wrapper — unless `kept` claims it, and answers how many had a boot to settle. For each one the
 * disposer is what its `mount` returned (held by `el.__x`), called once that boot resolves; a
 * `mount` that returned nothing has nothing to call. A rejected boot has nothing to dispose, and
 * the rejection is already on the element as `data-x-failed`. An island whose boot has not STARTED
 * (an `idle` one still waiting for the browser, a `visible` one never scrolled to) is settled
 * instead: the hydration runtime's `boot` answers an element that already has `__x` with it, so
 * the pending boot mounts nothing into markup that left the document — a mount nobody would ever
 * dispose. Works on a detached subtree, so the order against removing `root` does not matter.
 * Idempotent per island: one already let go of is skipped and not counted; one `kept` claimed is
 * untouched, so a later call may still dispose it. A disposer that throws is reported, not left as
 * an unhandled rejection: `reportDisposeFailure`.
 */
export function disposeIslands(
  root: Element,
  kept: (el: Element) => boolean = () => false,
): number {
  let disposed = 0;
  const under = root.querySelectorAll<IslandElement>(`[${ISLAND_ATTRIBUTE}]`);
  const islands: Iterable<IslandElement> = root.hasAttribute(ISLAND_ATTRIBUTE)
    ? [root, ...under]
    : under;
  for (const el of islands) {
    if (released.has(el) || kept(el)) continue;
    released.add(el);
    if (el.__x === undefined) {
      el.__x = Promise.resolve();
      continue;
    }
    disposed += 1;
    el.__x.then(
      (dispose) => {
        if (typeof dispose !== 'function') return;
        try {
          dispose();
        } catch (error: unknown) {
          reportDisposeFailure(error);
        }
      },
      () => {
        // A chunk that never arrived may be asked for again (`__r`), here for markup that is gone.
        el.__x = Promise.resolve();
        el.__r = 0;
      },
    );
  }
  return disposed;
}
