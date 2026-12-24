/**
 * The shared ISR store: pages and tag-fence generations as objects on a disk every replica
 * reads, so three web replicas hold ONE copy of a page and a purge on any of them takes it down
 * everywhere. Over `@ultimat3/storage`'s `StorageDriver` — `disk('isr')` — by its shape.
 */

import type { Page } from '@ultimat3/core';
import { finiteCount, isUltimateError, logger, renderThrowable } from '@ultimat3/core';
import type { IsrEntry, IsrStore, IsrTagFence } from './render-isr-store';
import { DEFAULT_ISR_MAX_BYTES, DEFAULT_ISR_MAX_ENTRIES } from './render-isr-store';
import type { WrittenUnder } from './render-isr-store-codec';
import {
  MAX_DISK_KEY,
  parseIsrEntry,
  segment,
  unsegment,
  writtenUnder,
} from './render-isr-store-codec';

/** One object of a listing: what eviction needs. `StorageListEntry` is one. */
export interface IsrDiskEntry {
  readonly key: string;
  readonly size: number;
  readonly lastModified?: Date | undefined;
}

/**
 * The calls this store makes. `@ultimat3/storage`'s `StorageDriver` satisfies it as it is, so
 * `storageIsrStore({ disk: disk('isr') })` needs no adapter; any other disk implementing these
 * five does too. Render takes no import of storage for it: the store needs a shape, not a package.
 */
export interface IsrDisk {
  put(
    key: string,
    body: Uint8Array,
    options?: { readonly contentType?: string | undefined },
  ): Promise<unknown>;
  /** Raises a coded `X_STORAGE_NOT_FOUND` for an absent key, as every shipped driver does. */
  get(key: string): Promise<{ readonly bytes: Uint8Array }>;
  delete(key: string): Promise<void>;
  list(options?: {
    readonly prefix?: string | undefined;
    readonly cursor?: string | null | undefined;
  }): Promise<Page<IsrDiskEntry>>;
}

export interface StorageIsrStoreOptions {
  readonly disk: IsrDisk;
  /** Every key this store writes starts with it. Default `isr/`. */
  readonly prefix?: string;
  /** Pages kept, across every replica. Default `DEFAULT_ISR_MAX_ENTRIES`. */
  readonly maxEntries?: number;
  /** Total stored bytes, across every replica. Default `DEFAULT_ISR_MAX_BYTES`. */
  readonly maxBytes?: number;
  /** How many writes, per process, between two sweeps of the bounds. Default 32. */
  readonly sweepEvery?: number;
  /** A fence token no other bump can have written. Injected so a test can name them. */
  readonly token?: () => string;
}

const NOT_FOUND = 'X_STORAGE_NOT_FOUND';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function storageIsrStore(options: StorageIsrStoreOptions): IsrStore {
  const { disk } = options;
  const prefix = options.prefix ?? 'isr/';
  // `finiteCount` at each default: a cap that arrived `NaN` (an unset env value) is no cap at all.
  const bounds = {
    maxEntries: finiteCount(
      'storageIsrStore',
      'maxEntries',
      options.maxEntries ?? DEFAULT_ISR_MAX_ENTRIES,
    ),
    maxBytes: finiteCount('storageIsrStore', 'maxBytes', options.maxBytes ?? DEFAULT_ISR_MAX_BYTES),
    sweepEvery: finiteCount('storageIsrStore', 'sweepEvery', options.sweepEvery ?? 32, 1),
  };
  const token = options.token ?? (() => crypto.randomUUID());
  const pages = `${prefix}page/`;
  /**
   * An address too long for one name. Apart from the rest: 33.2 decodes every name under `page/`, and
   * one it cannot read ends its listing, so each of its busts, for as long as the page is held. Nor
   * does it take one down, so a page here says what it was written `under` and `get` asks again.
   */
  const longPages = `${prefix}long/`;
  const objectOf = (path: string): string => {
    const name = segment(path);
    return `${name.includes('/') ? longPages : pages}${name}`;
  };
  const isLong = (path: string): boolean => objectOf(path).startsWith(longPages);
  /** Long addresses 33.2 wrote as one name, by the last listing: `delete` takes that one down too. */
  let oneName: ReadonlyMap<string, string> = new Map();
  const unheld = (path: string): boolean => objectOf(path).length > MAX_DISK_KEY;
  const fenceKey = (entity: string): string => `${prefix}fence/${segment(entity)}`;
  let writes = 0;

  /** The object's text, or `undefined` when there is none — the one refusal read as absence. */
  async function read(key: string): Promise<string | undefined> {
    try {
      return decoder.decode((await disk.get(key)).bytes);
    } catch (error) {
      if (isUltimateError(error) && error.code === NOT_FOUND) return undefined;
      throw error;
    }
  }

  async function listPages(): Promise<readonly IsrDiskEntry[]> {
    const all: IsrDiskEntry[] = [];
    for (const under of [pages, longPages]) {
      let cursor: string | null = null;
      do {
        const page: Page<IsrDiskEntry> = await disk.list({ prefix: under, cursor });
        all.push(...page.rows);
        cursor = page.nextCursor;
      } while (cursor !== null);
    }
    return all;
  }

  async function paths(): Promise<readonly string[]> {
    const held = new Set<string>();
    const whole = new Map<string, string>();
    for (const { key: object } of await listPages()) {
      const path = unsegment(object.slice(object.indexOf('/', prefix.length) + 1));
      if (path === undefined) {
        logger.warn('isr.store.name_unread', { object });
        continue;
      }
      held.add(path);
      if (object !== objectOf(path)) whole.set(path, object);
    }
    oneName = whole;
    return [...held].sort();
  }

  /**
   * Oldest WRITE first — an object's `lastModified`, the one clock every replica shares. Not
   * least recently used: a read that wrote would turn every hit into a PUT. An object whose disk
   * reports no time goes first, so a listing that cannot age still stays bounded.
   */
  async function sweep(): Promise<void> {
    const held = [...(await listPages())].sort(
      (a, b) => (a.lastModified?.getTime() ?? 0) - (b.lastModified?.getTime() ?? 0),
    );
    let bytes = held.reduce((sum, entry) => sum + entry.size, 0);
    let count = held.length;
    for (const oldest of held) {
      if (count <= bounds.maxEntries && bytes <= bounds.maxBytes) break;
      await disk.delete(oldest.key);
      count -= 1;
      bytes -= oldest.size;
    }
  }

  async function set(entry: IsrEntry, under?: WrittenUnder): Promise<void> {
    // Served and rendered again: a visitor chooses the address, so a long one is no error.
    if (unheld(entry.path)) return;
    const page = under === undefined || !isLong(entry.path) ? entry : { ...entry, under };
    const body = encoder.encode(JSON.stringify(page));
    // Kept, it would evict every other page and still be over the cap on its own. Measured on
    // the bytes written — the size the sweep counts — never on `html.length`.
    if (body.byteLength > bounds.maxBytes) {
      await disk.delete(objectOf(entry.path));
      return;
    }
    await disk.put(objectOf(entry.path), body, { contentType: 'application/json' });
  }

  /**
   * Every so many writes, and after the page is known to be kept: a listing and its deletes take their time,
   * and an old page stood there unchecked for as long. The page is kept whether or not the sweep can be made.
   */
  async function sweepAtTimes(): Promise<void> {
    writes += 1;
    if (writes % bounds.sweepEvery !== 1 && bounds.sweepEvery !== 1) return;
    try {
      await sweep();
    } catch (error) {
      logger.warn('isr.store.sweep_failed', { error: renderThrowable(error) });
    }
  }

  /** The page as it is stored; `busted` asks whether its fence has moved since it was written. */
  async function held(path: string) {
    const text = unheld(path) ? undefined : await read(objectOf(path));
    if (text === undefined) return undefined;
    const entry = parseIsrEntry(text, path);
    if (entry === undefined) {
      logger.warn('isr.store.entry_invalid', { path });
      return undefined;
    }
    const busted = async (): Promise<boolean> => {
      const under = isLong(path) ? writtenUnder(text) : undefined;
      return under !== undefined && (await reading(under.entities)) !== under.reading;
    };
    return { entry, busted };
  }

  async function get(path: string): Promise<IsrEntry | undefined> {
    const page = await held(path);
    return page === undefined || (await page.busted()) ? undefined : page.entry;
  }

  const reading = async (entities: readonly string[]): Promise<string> =>
    (await Promise.all(entities.map(async (entity) => (await read(fenceKey(entity))) ?? '0'))).join(
      ',',
    );

  /**
   * A bump writes a TOKEN no other bump wrote, never a counter: two replicas incrementing at once
   * would both write `n + 1`, and a slow one writing `n` back would make an older reading current
   * again. Any bump that starts after a reading leaves a value that reading never held.
   */
  const tagFence: IsrTagFence = {
    sample: reading,
    bump: async (entities) => {
      await Promise.all(
        entities.map((entity) => disk.put(fenceKey(entity), encoder.encode(token()))),
      );
    },
    /**
     * Write, then check again — a disk has no compare-and-put. A bust whose bump lands after the
     * second read began after this page was written, so its listing (`revalidateHeld` lists after
     * it bumps) finds the page and takes it down; one that lands before is seen here, and the page
     * is deleted again. Either way no page outlives a bust that its render predates.
     */
    setIfCurrent: async (entry, entities, sampled) => {
      if ((await reading(entities)) !== sampled) return false;
      await set(entry, { entities, reading: sampled });
      const current = (await reading(entities)) === sampled;
      if (!current) await disk.delete(objectOf(entry.path));
      await sweepAtTimes();
      return current;
    },
  };

  return {
    tagFence,
    get,
    set: async (entry) => {
      await set(entry);
      await sweepAtTimes();
    },
    markStale: async (path) => {
      // As it is stored: the bust that marks it has moved the fence already. The mark says no more of
      // `under`, so the copy is answered once more, as the route declared.
      const entry = (await held(path))?.entry;
      if (entry === undefined) return false;
      // Written again it would be the newest: the copies of a build that is gone, marked by every bust, would
      // push out the pages of the one that serves.
      if (entry.stale) return true;
      // A read-modify-write: a page regenerated between the two is marked stale too, which costs
      // one render and never serves a stale page as fresh.
      await disk.put(objectOf(path), encoder.encode(JSON.stringify({ ...entry, stale: true })), {
        contentType: 'application/json',
      });
      return true;
    },
    delete: async (path) => {
      if (!unheld(path)) await disk.delete(objectOf(path));
      const whole = oneName.get(path);
      if (whole !== undefined) await disk.delete(whole);
    },
    paths,
  };
}
