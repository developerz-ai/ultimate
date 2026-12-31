// The tabs of one session: which opened which, and the one count that orders triggers, tabs and
// files. On Chrome 159 the library says `popup` 400 ms after the tab opened, by then maybe after
// another click, and a download names only the frame it began in: both are answered from here.

import type { CdpFrameLike, CdpPageLike } from './cdp-port';

/** The page the session opened, or a tab the site opened. A file keeps its tab, open or closed. */
export interface SiteTab {
  readonly opener: SiteTab | undefined;
  readonly born: number;
  /** The library's page of it, once a document is there. */
  readonly page: CdpPageLike | undefined;
  /** Settles with that page, or with nothing when the tab closes before there is one. */
  readonly loaded: Promise<CdpPageLike | undefined>;
  /** Whether the run holds it: the first tab always, any other once `popup()` answered it. */
  taken: boolean;
}

export interface TabBook {
  /** The next number of the one count. */
  tick(): number;
  /** A click, a key or a navigation on `page`: what came before it is no answer of it. */
  mark(page: CdpPageLike): void;
  /** The last trigger on `page`, `0` before the first. */
  markOf(page: CdpPageLike): number;
  /** The site opened `id`, told the moment it did. */
  opened(id: string, opener: string): void;
  closed(id: string): void;
  /** What `page` opened since its last trigger and nobody took, in the order it did. None is closed. */
  openedBy(page: CdpPageLike): readonly SiteTab[];
  /** The tab a frame is in, or the first tab for a frame nobody knows. */
  tabOf(frameId: unknown): SiteTab;
  /** Brings the tab forward, when another may be in front of it. */
  toFront(page: CdpPageLike): Promise<void>;
}

const asPage = (payload: unknown): CdpPageLike | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const page = payload as Partial<CdpPageLike>;
  return typeof page.goto === 'function' && typeof page.on === 'function'
    ? (payload as CdpPageLike)
    : undefined;
};

/** The protocol's id of a frame, which puppeteer keeps on it. */
const idOf = (frame: CdpFrameLike): unknown => (frame as { readonly _id?: unknown })._id;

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
  page: CdpPageLike | undefined;
  readonly load: (page: CdpPageLike | undefined) => void;
}

const tabFrom = (opener: SiteTab | undefined, born: number): OpenTab => {
  const { promise: loaded, resolve: load } = Promise.withResolvers<CdpPageLike | undefined>();
  return { opener, born, page: undefined, loaded, load, taken: false };
};

export function tabBook(first: CdpPageLike): TabBook {
  let count = 0;
  let front: CdpPageLike | undefined = first;
  /** Moves of the site's own, so one that lands while a tab is brought forward is not forgotten. */
  let moves = 0;
  const marks = new WeakMap<CdpPageLike, number>();
  const root = tabFrom(undefined, 0);
  root.taken = true;
  root.page = first;
  root.load(first);
  /** Those the site opened and that are open, by target id. */
  const tabs = new Map<string, OpenTab>();
  /** The ids of the closed: the library may still tell of one. */
  const closed = new Set<string>();
  const markOf = (page: CdpPageLike): number => marks.get(page) ?? 0;
  const moved = (): void => {
    front = undefined;
    moves += 1;
  };
  const tick = (): number => {
    count += 1;
    return count;
  };
  const add = (id: string, opener: SiteTab, born: number): OpenTab => {
    const tab = tabFrom(opener, born);
    tabs.set(id, tab);
    return tab;
  };
  const tabOf = (id: unknown): SiteTab =>
    (typeof id === 'string' ? tabs.get(id) : undefined) ??
    [root, ...tabs.values()].find((tab) =>
      tab.page?.frames().some((frame) => idOf(frame) === id),
    ) ??
    root;
  /** A browser that tells of no tab has it known from here on, in the order the library told them. */
  const told = async (
    page: CdpPageLike,
    arrived: number,
    opener: Promise<SiteTab | undefined>,
  ): Promise<SiteTab | undefined> => {
    // Both before the look, and nothing awaited after it: the browser may tell of the tab meanwhile.
    const [from, id] = await Promise.all([opener, targetIdOf(page)]);
    if (id !== undefined && closed.has(id)) return undefined;
    const tab =
      (id === undefined ? undefined : tabs.get(id)) ??
      add(id ?? `told ${String(arrived)}`, from ?? root, arrived);
    tab.page = page;
    tab.load(page);
    return tab;
  };
  // From the moment there is a page: a tab may open its own before the run takes it.
  const listen = (page: CdpPageLike, tab: Promise<SiteTab | undefined>): void => {
    page.on('popup', (payload) => {
      const popup = asPage(payload);
      if (popup !== undefined) listen(popup, told(popup, tick(), tab));
    });
  };
  listen(first, Promise.resolve(root));
  return {
    tick,
    mark: (page) => void marks.set(page, tick()),
    markOf,
    opened(id, opener): void {
      if (!tabs.has(id)) add(id, tabOf(opener), tick());
      moved();
    },
    closed(id): void {
      tabs.get(id)?.load(undefined);
      closed.add(id);
      if (tabs.delete(id)) moved();
    },
    openedBy: (page) =>
      [...tabs.values()]
        .filter((tab) => !tab.taken && tab.opener?.page === page && tab.born > markOf(page))
        .sort((a, b) => a.born - b.born),
    tabOf,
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
