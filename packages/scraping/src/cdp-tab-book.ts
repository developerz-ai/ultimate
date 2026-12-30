// The tabs of one session: which opened which, in what order beside the run's own triggers, whose
// a download is, and which one is in front. On Chrome 159 the library says `popup` 400 ms after the
// tab opened, by then maybe after another click, and a download names only the frame it began in.

import type { CdpPageLike } from './cdp-port';

/**
 * A tab the site opened, or the one it was opened from. A file keeps the tab it began in, so whose
 * the file is outlives the tab.
 */
export interface SiteTab {
  readonly opener: SiteTab | undefined;
  readonly born: number;
  /** The library's page of it, once it was told; nothing for a tab that closed before that. */
  readonly loaded: Promise<CdpPageLike | undefined>;
  /** The run's page of it, once it holds one: `handedOut` alone sets it. */
  held: CdpPageLike | undefined;
}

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
  /** The library has a page of `id`. Its tab, or nothing for one this browser never told of. */
  told(id: string | undefined, page: CdpPageLike): SiteTab | undefined;
  /** Whether the opener of `tab` opened another before it, after `since`, that is still loading. */
  waitsForEarlier(tab: SiteTab, since: number): boolean;
  /** `popup()` gave the run `tab` as `page`, opened from `from`. */
  handedOut(tab: SiteTab | undefined, page: CdpPageLike, from: CdpPageLike): void;
  /** The tab `id` names, while it is open. */
  tabOf(id: unknown): SiteTab | undefined;
  /** The run's page of `tab`, or of the nearest that opened it. */
  heldBy(tab: SiteTab | undefined): CdpPageLike | undefined;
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

interface OpenTab extends SiteTab {
  told: boolean;
  readonly load: (page: CdpPageLike | undefined) => void;
}

export function tabBook(first: CdpPageLike): TabBook {
  let count = 0;
  let front: CdpPageLike | undefined = first;
  /** Moves of the site's own, so one that lands while a tab is brought forward is not forgotten. */
  let moves = 0;
  const marks = new WeakMap<CdpPageLike, number>();
  const tabs = new Map<string, OpenTab>();
  const add = (id: string, opener: SiteTab | undefined, born: number): OpenTab => {
    const { promise: loaded, resolve: load } = Promise.withResolvers<CdpPageLike | undefined>();
    const tab: OpenTab = { opener, born, loaded, load, held: undefined, told: false };
    tabs.set(id, tab);
    return tab;
  };
  /** The one it was opened from, which the browser tells of only as an opener. */
  const root = (id: string): OpenTab => {
    const tab = add(id, undefined, 0);
    tab.load(undefined);
    return tab;
  };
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
      add(id, tabs.get(opener) ?? root(opener), tick());
      moved();
    },
    closed(id): void {
      tabs.get(id)?.load(undefined);
      if (tabs.delete(id)) moved();
    },
    told(id, page): SiteTab | undefined {
      const tab = id === undefined ? undefined : tabs.get(id);
      if (tab === undefined) return undefined;
      tab.told = true;
      tab.load(page);
      return tab;
    },
    waitsForEarlier: (tab, since) =>
      [...tabs.values()].some(
        (each) =>
          each.opener !== undefined &&
          each.opener === tab.opener &&
          !each.told &&
          each.born > since &&
          each.born < tab.born,
      ),
    handedOut(tab, page, from): void {
      if (tab === undefined) return;
      tab.held = page;
      if (tab.opener !== undefined) tab.opener.held = from;
    },
    tabOf: (id) => (typeof id === 'string' ? tabs.get(id) : undefined),
    heldBy(tab): CdpPageLike | undefined {
      let next = tab;
      while (next !== undefined && next.held === undefined) next = next.opener;
      return next?.held;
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
