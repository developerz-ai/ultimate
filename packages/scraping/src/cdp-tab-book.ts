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
  /** What `page` opened after `since` and nobody took, in the order it did. None is closed. */
  openedBy(page: CdpPageLike, since: number): readonly SiteTab[];
  /** The tab a frame is in, one just closed as well, or the first tab for a frame nobody knows. */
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

/** How many closed tabs are remembered. A file and the library's word of one follow it by moments. */
export const MAX_CLOSED_TABS = 32;

interface OpenTab extends SiteTab {
  opener: SiteTab | undefined;
  born: number;
  page: CdpPageLike | undefined;
  /** The target's, once it is known. */
  id: string | undefined;
  readonly load: (page: CdpPageLike | undefined) => void;
}

const tabFrom = (opener: SiteTab | undefined, born: number): OpenTab => {
  const { promise: loaded, resolve: load } = Promise.withResolvers<CdpPageLike | undefined>();
  return { opener, born, page: undefined, id: undefined, loaded, load, taken: false };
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
  /** Those the site opened and that are open, and which of them a page of the library's is. */
  const open = new Set<OpenTab>();
  const tabOfPage = new WeakMap<CdpPageLike, OpenTab>([[first, root]]);
  const byId = new Map<string, OpenTab>();
  /** The last that closed: what one opened, and a file of it, is not the first tab's for that. */
  const closed = new Map<string, OpenTab>();
  const moved = (): void => {
    front = undefined;
    moves += 1;
  };
  const tick = (): number => {
    count += 1;
    return count;
  };
  const name = (tab: OpenTab, id: string): void => {
    tab.id = id;
    byId.set(id, tab);
  };
  const close = (tab: OpenTab): void => {
    if (!open.delete(tab)) return;
    tab.load(undefined);
    moved();
    if (tab.id === undefined) return;
    byId.delete(tab.id);
    closed.set(tab.id, tab);
    for (const oldest of closed.keys()) {
      if (closed.size <= MAX_CLOSED_TABS) break;
      closed.delete(oldest);
    }
  };
  const tabOf = (id: unknown): SiteTab =>
    (typeof id === 'string' ? (byId.get(id) ?? closed.get(id)) : undefined) ??
    [root, ...open].find((tab) => tab.page?.frames().some((frame) => idOf(frame) === id)) ??
    root;
  /** `tab` holds the place of `page` since the library told of it; the browser may have told too. */
  const identify = async (page: CdpPageLike, tab: OpenTab): Promise<void> => {
    const id = await targetIdOf(page);
    const known = id === undefined ? undefined : (byId.get(id) ?? closed.get(id));
    if (known === undefined) {
      if (id !== undefined) name(tab, id);
      // Closed while it was asked who it is: its name is all there is to keep.
      if (!open.has(tab)) {
        open.add(tab);
        close(tab);
        return;
      }
      tab.page = page;
      tab.load(page);
      return;
    }
    // One tab, and the browser's word of it is the older. Of its end, the library's may be.
    const isClosed = !open.delete(tab);
    tab.load(undefined);
    tabOfPage.set(page, known);
    for (const each of open) if (each.opener === tab) each.opener = known;
    if (isClosed) close(known);
    if (!open.has(known)) return;
    known.page = page;
    known.load(page);
  };
  // From the moment there is a page: a tab may open its own before the run takes it.
  const listen = (page: CdpPageLike): void => {
    page.on('popup', (payload) => {
      const popup = asPage(payload);
      if (popup === undefined) return;
      // All of it before anything is awaited. A browser that tells of no tab has the order they
      // came in from here, and the one that is in front.
      moved();
      const tab = tabFrom(tabOfPage.get(page), tick());
      open.add(tab);
      tabOfPage.set(popup, tab);
      popup.on('close', () => close(tabOfPage.get(popup) ?? tab));
      listen(popup);
      void identify(popup, tab);
    });
  };
  listen(first);
  return {
    tick,
    mark: (page) => void marks.set(page, tick()),
    markOf: (page) => marks.get(page) ?? 0,
    opened(id, opener): void {
      if (!byId.has(id)) {
        const tab = tabFrom(tabOf(opener), tick());
        name(tab, id);
        open.add(tab);
      }
      moved();
    },
    closed(id): void {
      const tab = byId.get(id);
      if (tab !== undefined) close(tab);
    },
    openedBy: (page, since) =>
      [...open]
        .filter((tab) => !tab.taken && tab.opener?.page === page && tab.born > since)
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
