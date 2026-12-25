/**
 * What this process told the store to take down and the store has not confirmed. A write is acknowledged
 * whether or not the store was up, and nobody repeats its bust: so it is written down first, told next,
 * and told again until the store has done it. Until then a copy it covers is not fresh, whatever the
 * store says of it (`owes`). In memory: the process that ends takes it along.
 */

import type { CacheTag } from '@ultimat3/cache';
import { parseTag } from '@ultimat3/cache';
import { runToCompletion } from '@ultimat3/core';
import type { BuildPages } from './render-isr-builds';
import { pageOf } from './render-isr-builds';
import type { StorePulse } from './render-isr-calls';
import { AT_ONCE, storeCalls } from './render-isr-calls';
import {
  entitiesOf,
  inTime,
  LISTING_MS,
  noAnswer,
  pause,
  STORE_AGAIN_MS,
  STORE_ANSWER_MS,
  storeFailed,
  waitedInVain,
} from './render-isr-keep';

/** Before the key of another build's copy, which is no page of this one: a page's begins with `/`. */
const OTHERS = 'other build ';
/** Before a page whose copies of the other builds a listing has yet to find. */
const UNLISTED = 'other builds of ';

export interface BustsOptions {
  readonly pages: BuildPages;
  readonly pulse: StorePulse;
  /** Whether a bust deletes this page, as its route declared, or marks it. */
  readonly purges: (path: string) => boolean;
  /** Which keys belong to a route under these tags; `undefined` when none of the table does. */
  readonly ownedBy: (tags: readonly CacheTag[]) => ((key: string) => boolean) | undefined;
}

export interface Busts {
  /** Grows with every bust: read before a copy is asked for, and handed to `owes`. */
  count(): number;
  /**
   * Whether a copy asked for after bust `since` may be of before a write: a bust of the page, or of a tag
   * it is under, is unconfirmed, or came while the store was answering.
   */
  owes(path: string, tags: readonly CacheTag[], since: number): boolean;
  /** Written down now, and told with the next bust or by itself soon after. */
  owe(path: string): void;
  /**
   * A write of the page ended nobody knows how, so it may be there, and older than a bust of another
   * process. Taken down soon after, unless `current` says that none came.
   */
  doubt(path: string, current: () => Promise<boolean>): void;
  /**
   * Everything held under `tags`, and every page `owe`d, taken down; answers the pages of this build.
   * Waits for as long as the store goes on answering, and throws what it did not confirm.
   */
  bust(tags: readonly CacheTag[]): Promise<readonly string[]>;
  /**
   * One page, in the copy of every build. `false`: the store holds none. Throws what it did not confirm of
   * this build's: the others are told behind it when the listing that finds them is slow, or refused.
   */
  mark(path: string): Promise<boolean>;
  /** This build's copy of a page, as its route purges. Never throws: what failed is told again. */
  takeDown(path: string): Promise<void>;
}

interface Owed {
  readonly at: number;
  /** Somebody is telling the store, or has tried, or it is in doubt: only the repetition takes it up. */
  readonly begun: boolean;
  /** Nothing to take down if this holds. */
  readonly unless?: () => Promise<boolean>;
}

export function storeBusts({ pages, pulse, purges, ownedBy }: BustsOptions): Busts {
  const { store } = pages;
  const { ask, isHung, listen } = storeCalls(pulse);
  /** Counts everything ever owed, so that a confirmation settles what came before it and no more. */
  let last = 0;
  const owedTags = new Map<string, number>();
  /** The newest bust of each entity, confirmed or not: as many as the app declares. */
  const newest = new Map<string, number>();
  const owedPages = new Map<string, Owed>();
  /** Settled when something was not confirmed, or is owed and nobody is telling. */
  let left = Promise.withResolvers<void>();

  /** The store that holds `name`, and the key it holds it under. */
  const placeOf = (name: string): [Pick<typeof store, 'markStale' | 'delete'>, string] =>
    name.startsWith(OTHERS) ? [pages.shared, name.slice(OTHERS.length)] : [store, name];
  const drop = async (name: string): Promise<void> => {
    const [at, key] = placeOf(name);
    return ask('delete', name, () => at.delete(key));
  };
  /** A copy that cannot be marked is deleted: some disks write a name once and refuse the second time. */
  async function mark(name: string): Promise<boolean> {
    const [at, key] = placeOf(name);
    try {
      return await ask('markStale', name, () => at.markStale(key));
    } catch (error) {
      if (waitedInVain(error)) throw error;
      storeFailed('markStale', key, error);
      await drop(name);
      return true;
    }
  }
  /** As its route declared, whichever build's it is: a copy that may still be answered is, once more. */
  async function remove(name: string): Promise<unknown> {
    const unless = owedPages.get(name)?.unless;
    if (unless !== undefined && (await ask('sample', name, unless))) return undefined;
    return purges(placeOf(name)[1]) ? drop(name) : mark(name);
  }

  function owePage(name: string, begun: boolean): number {
    last += 1;
    owedPages.set(name, { at: last, begun });
    return last;
  }
  function settle(name: string, at: number): void {
    if ((owedPages.get(name)?.at ?? at) <= at) owedPages.delete(name);
  }
  /** The keys the other builds hold these pages under. */
  const othersOf = (keys: readonly string[], wanted: (key: string) => boolean): string[] =>
    keys.filter(wanted).map((key) => `${OTHERS}${key}`);
  const listing = () => ask('paths', 'listing', () => pages.held(), LISTING_MS);
  async function markOthers(path: string): Promise<boolean> {
    const { others } = await listing();
    const theirs = othersOf(others, (key) => pageOf(key) === path);
    return (await Promise.all(theirs.map(mark))).includes(true);
  }
  /** One page told, and settled if the store did it. */
  async function one<T>(name: string, tell: () => Promise<T>): Promise<T> {
    const at = owePage(name, true);
    const telling = async (): Promise<T> => {
      const said = await tell();
      settle(name, at);
      return said;
    };
    try {
      return await inTime('a bust', runToCompletion(telling));
    } catch (error) {
      left.resolve();
      throw error;
    }
  }

  /**
   * The store told of `tags` and of `named`, each page whatever becomes of the others: but once one was
   * waited for in vain no further page is begun. The rest is owed, and told with the next.
   */
  async function tell(
    tags: readonly CacheTag[],
    named: readonly string[],
  ): Promise<readonly string[]> {
    const at = last;
    const refused: unknown[] = [];
    const tried = async (work: () => Promise<unknown>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        refused.push(error);
      }
    };
    const unlisted = named.filter((name) => name.startsWith(UNLISTED));
    const names = new Set(named.filter((name) => !name.startsWith(UNLISTED)));
    let mine: readonly string[] = [];
    const owned = tags.length === 0 ? undefined : ownedBy(tags);
    if (owned !== undefined) {
      // The fence before the listing: a write that passed its check before it moved is in the listing,
      // and one that checks after it is refused there.
      const { tagFence } = store;
      if (tagFence !== undefined) {
        const bump = (entity: string) =>
          ask('bump', `fence ${entity}`, () => tagFence.bump([entity]));
        await tried(async () => Promise.all(entitiesOf(tags).map(bump)));
      }
    }
    if (owned !== undefined || unlisted.length > 0) {
      await tried(async () => {
        const held = await listing();
        if (owned !== undefined) mine = held.mine.filter(owned);
        const wanted = new Set(unlisted.map((name) => name.slice(UNLISTED.length)));
        const others = othersOf(
          held.others,
          (key) => owned?.(key) === true || wanted.has(pageOf(key)),
        );
        // Each page is owed by itself from here, so one the store cannot take down is that page alone.
        // And whatever a write of it in doubt says: the copy listed may be the one of before the bust.
        for (const name of [...mine, ...others]) {
          names.add(name);
          owedPages.set(name, { at: Math.max(owedPages.get(name)?.at ?? 0, at), begun: true });
        }
        for (const name of unlisted) settle(name, at);
      });
    }
    if (refused.length === 0) {
      for (const entity of entitiesOf(tags)) {
        if ((owedTags.get(entity) ?? at) <= at) owedTags.delete(entity);
      }
    }
    // What is known to hang is not asked for, so it does not end the telling of the others.
    const due = [...names].filter((name) => !isHung(name));
    if (due.length < names.size) refused.push(noAnswer('a bust', STORE_ANSWER_MS));
    let inVain = false;
    const next = async (): Promise<void> => {
      for (let name = due.pop(); name !== undefined && !inVain; name = due.pop()) {
        try {
          await remove(name);
          settle(name, at);
        } catch (error) {
          refused.push(error);
          inVain ||= waitedInVain(error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, due.length) }, next));
    if (refused.length > 0) throw refused[0];
    return mine;
  }

  /**
   * `tell`, waited for until the store has done nothing it was asked for `STORE_ANSWER_MS`: a thousand pages
   * take as long as they take, and a thousand refusals are no reason to wait. It goes on without whoever
   * waited, so not in their request: a store over a database would refuse it once that is over. What is not
   * confirmed by then is told again.
   */
  async function told(
    tags: readonly CacheTag[],
    named: readonly string[],
  ): Promise<readonly string[]> {
    const quiet = Promise.withResolvers<never>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const heard = (): void => {
      clearTimeout(timer);
      const refuse = (): void => quiet.reject(noAnswer('a bust', STORE_ANSWER_MS));
      timer = setTimeout(refuse, STORE_ANSWER_MS);
    };
    heard();
    const stop = listen(heard);
    try {
      return await Promise.race([runToCompletion(() => tell(tags, named)), quiet.promise]);
    } catch (error) {
      left.resolve();
      throw error;
    } finally {
      stop();
      clearTimeout(timer);
    }
  }
  /**
   * Tells the store again of all that is still owed, once it has answered a question: a thousand calls are
   * not the way to find out. One loop, begun with the controller, so it runs in no request and in no
   * transaction: the ones the busts were made in are over.
   */
  async function repeat(): Promise<void> {
    for (;;) {
      await left.promise;
      await pause(STORE_AGAIN_MS);
      const owes = (): boolean => owedTags.size > 0 || owedPages.size > 0;
      // While it is silent the answer is that of the next question due, so there is no pause before that.
      while (owes() && !(await pulse.answers())) if (!pulse.silent()) await pause(STORE_AGAIN_MS);
      left = Promise.withResolvers();
      if (!owes()) continue;
      await told([...owedTags.keys()].map(parseTag), [...owedPages.keys()]).catch(
        (error: unknown) => storeFailed('a bust', undefined, error),
      );
    }
  }
  void repeat();

  return {
    count: () => last,
    owes: (path, tags, since) =>
      (owedPages.size > 0 && owedPages.has(path)) ||
      (owedTags.size > 0 && tags.some((one) => owedTags.has(one.entity))) ||
      (last !== since && tags.some((one) => (newest.get(one.entity) ?? 0) > since)),
    owe(path) {
      owePage(path, false);
      owePage(`${UNLISTED}${path}`, false);
      left.resolve();
    },
    doubt(path, current) {
      // Owed already, it goes whatever the store says of the write.
      if (owedPages.has(path)) return;
      last += 1;
      owedPages.set(path, { at: last, begun: true, unless: current });
      left.resolve();
    },
    bust(tags) {
      const named = [...owedPages].flatMap(([name, { begun }]) => (begun ? [] : [name]));
      for (const name of named) owePage(name, true);
      last += 1;
      if (ownedBy(tags) !== undefined) {
        for (const entity of entitiesOf(tags)) {
          owedTags.set(entity, last);
          newest.set(entity, last);
        }
      }
      return told(tags, named);
    },
    async mark(path) {
      const others = one(`${UNLISTED}${path}`, () => markOthers(path)).catch((error: unknown) => {
        storeFailed('a bust', path, error);
        return false;
      });
      const mine = await one(path, () => mark(path));
      return (await others) || mine;
    },
    takeDown: (path) =>
      one(path, () => remove(path)).then(
        () => undefined,
        (error: unknown) => storeFailed('a bust', path, error),
      ),
  };
}
