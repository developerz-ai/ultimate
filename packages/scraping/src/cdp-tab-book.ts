// The tabs of one session: which opened which, in what order beside the run's own triggers, whose
// a download is, and which one is in front. On Chrome 159 the library says `popup` 400 ms after the
// tab opened, by then maybe after another click, and a download names only the frame it began in.

import type { CdpPageLike } from './cdp-port';

export interface TabBook {
  /** The next number of the one count that orders triggers, tabs and downloads. */
  tick(): number;
  /** A click, a key or a navigation on `page`: what came before it is no answer of it. */
  mark(page: CdpPageLike): void;
  /** The last trigger on `page`, `0` before the first. */
  markOf(page: CdpPageLike): number;
  /** The site opened `id` from `opener`, told the moment it did. */
  opened(id: string, opener: string): void;
  closed(id: string): void;
  /** When `id` opened, or nothing for a tab this browser never told of. */
  bornAt(id: string | undefined): number | undefined;
  /** `popup()` gave the run `id` as `page`, opened from `from`. */
  handedOut(id: string | undefined, page: CdpPageLike, from: CdpPageLike): void;
  /** `id`, the tab that opened it, and so on up: read while they are open, a file's tab closes. */
  family(id: unknown): readonly string[];
  /** The nearest of a family the run holds a page of. */
  heldBy(family: readonly string[]): CdpPageLike | undefined;
  /** Brings the tab forward, when another may be in front of it. */
  toFront(page: CdpPageLike): Promise<void>;
}

/** The target's own id, which is its main frame's as well. Nothing from a browser that will not say. */
export async function targetIdOf(page: CdpPageLike): Promise<string | undefined> {
  try {
    const session = await page.createCDPSession?.();
    if (session === undefined) return undefined;
    try {
      const answer = await session.send('Target.getTargetInfo');
      const info = (answer as { targetInfo?: { targetId?: unknown } } | undefined)?.targetInfo;
      return typeof info?.targetId === 'string' ? info.targetId : undefined;
    } finally {
      await session.detach();
    }
  } catch {
    return undefined;
  }
}

export function tabBook(first: CdpPageLike): TabBook {
  let count = 0;
  let front: CdpPageLike | undefined = first;
  /** Moves of the site's own, so one that lands while a tab is brought forward is not forgotten. */
  let moves = 0;
  const marks = new WeakMap<CdpPageLike, number>();
  const tabs = new Map<string, { readonly opener: string; readonly born: number }>();
  const pages = new Map<string, CdpPageLike>();
  const moved = (): void => {
    front = undefined;
    moves += 1;
  };
  const tick = (): number => {
    count += 1;
    return count;
  };
  return {
    tick,
    mark: (page) => void marks.set(page, tick()),
    markOf: (page) => marks.get(page) ?? 0,
    opened(id, opener): void {
      tabs.set(id, { opener, born: tick() });
      moved();
    },
    closed(id): void {
      pages.delete(id);
      if (tabs.delete(id)) moved();
    },
    bornAt: (id) => (id === undefined ? undefined : tabs.get(id)?.born),
    handedOut(id, page, from): void {
      if (id === undefined) return;
      pages.set(id, page);
      const opener = tabs.get(id)?.opener;
      if (opener !== undefined) pages.set(opener, from);
    },
    family(id): readonly string[] {
      const found: string[] = [];
      let next = typeof id === 'string' ? id : undefined;
      while (next !== undefined && !found.includes(next)) {
        found.push(next);
        next = tabs.get(next)?.opener;
      }
      return found;
    },
    heldBy(family): CdpPageLike | undefined {
      const id = family.find((each) => pages.has(each));
      return id === undefined ? undefined : pages.get(id);
    },
    async toFront(page): Promise<void> {
      if (front === page) return;
      const before = moves;
      try {
        const session = await page.createCDPSession?.();
        if (session === undefined) return;
        try {
          await session.send('Page.bringToFront');
          if (before === moves) front = page;
        } finally {
          await session.detach();
        }
      } catch {
        // A tab that is gone: the verb itself says so, with its own name in the cause.
      }
    },
  };
}
