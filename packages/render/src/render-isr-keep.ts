/**
 * What a controller asks of its store for a VISITOR. A store that is down, or does not answer, costs
 * them the copy, never the page: it is rendered, answered uncached, and the failure is logged. What a
 * bust asks is in `render-isr-busts.ts`.
 *
 * But for the read, none of it is the visitor's own, so it runs to its end (`runToCompletion`): a store
 * over a database hears their request, and one who left would take the page from those who stayed.
 */

import type { CacheTag } from '@ultimat3/cache';
import {
  isUltimateError,
  logger,
  renderThrowable,
  runToCompletion,
  UltimateError,
} from '@ultimat3/core';
import type { StorePulse } from './render-isr-calls';
import type { IsrAnswer, IsrEntry, IsrStore } from './render-isr-store';

/**
 * How long anybody waits for the store: far above what a disk or a bucket takes to answer, far below a
 * request's own budget, which a store that never answers used up.
 */
export const STORE_ANSWER_MS = 2_000;

/** How often a store that did not answer is asked again, and one that did not confirm a bust told again. */
export const STORE_AGAIN_MS = 5_000;

/** A listing is as long as the store is large, and slow is not gone. No visitor waits for one. */
export const LISTING_MS = 30_000;

/** Told, whichever call it was: `asked` is the store's own method. */
export function storeFailed(asked: string, path: string | undefined, error: unknown): undefined {
  const of = path === undefined ? {} : { path };
  logger.warn('isr.store.failed', { asked, ...of, error: renderThrowable(error) });
}

export const noAnswer = (asked: string, waitMs: number): UltimateError =>
  new UltimateError({
    code: 'X_TIMEOUT',
    cause: `the isr store did not answer ${asked} within ${waitMs}ms; a page it does not answer for is rendered for its visitor, and a bust it has not confirmed is repeated once it answers`,
    fix: 'x doctor --json   # names the service this pod cannot reach; the store is the isrStore of apps/*/runtime.ts',
    meta: { asked, timeoutMs: waitMs },
  });

/**
 * `answer`, or a refusal once `waitMs` have passed. It ends the WAIT and nothing else: what was asked
 * goes on, and whoever asked says what it still does when it lands late.
 */
export function inTime<T>(
  asked: string,
  answer: IsrAnswer<T>,
  waitMs: number = STORE_ANSWER_MS,
): Promise<T> {
  // `memoryIsrStore` has answered already: no timer for it.
  if (!(answer instanceof Promise)) return Promise.resolve(answer);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(noAnswer(asked, waitMs)), waitMs);
    answer.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Whether the call was waited for in vain, by `inTime` or by the store itself. */
export const waitedInVain = (error: unknown): boolean =>
  isUltimateError(error) && error.code === 'X_TIMEOUT';

/** Holds no process open. */
export const pause = (ms: number): Promise<void> =>
  new Promise((go) => {
    setTimeout(go, ms).unref?.();
  });

/**
 * As long as a `fetch` has. A client that never gives up on a call is no reason to keep its place longer:
 * a bound on what is open would be reached once, and hold until a restart.
 */
const LOST_MS = 300_000;

/** The calls waited for in vain that nothing has answered since, each on a connection of the process. */
export function lostCalls() {
  let open = 0;
  return {
    open: () => open,
    /** Settles once the store has answered it after all. */
    add(answer: IsrAnswer<unknown>): Promise<void> {
      open += 1;
      const answered = Promise.resolve(answer).then(
        () => undefined,
        () => undefined,
      );
      void Promise.race([answered, pause(LOST_MS)]).then(() => {
        open -= 1;
      });
      return answered;
    },
  };
}

/** Of the 256 requests a process has, beside what the busts and the questions may hold. */
const MOST_LOST = 128;

/** The one write a render was allowed, and whether the store has heard of a bust since. */
export interface KeptWrite {
  write(entry: IsrEntry): IsrAnswer<boolean>;
  /** `undefined`: a store with no fence cannot say. */
  readonly current?: () => Promise<boolean>;
}

export interface PageKeeper {
  read(path: string): IsrAnswer<IsrEntry | undefined>;
  /**
   * The store's fence read NOW, before the render reads its rows; answers the one write it allows, so a
   * page rendered from rows older than another process's bust is refused. `undefined` while the store
   * does not answer, for this page or for any, or has too many calls of ours open: the page is not kept.
   */
  begin(path: string, tags: readonly CacheTag[]): Promise<KeptWrite | undefined>;
  drop(path: string): Promise<void>;
}

/** The store's fence is keyed by tag ENTITY: `post` for `post` and `post:1` alike. */
export const entitiesOf = (tags: readonly CacheTag[]): readonly string[] =>
  [...new Set(tags.map((one) => one.entity))].sort();

export function pageKeeper(store: IsrStore, pulse: StorePulse): PageKeeper {
  /**
   * Pages the store was asked about in vain. Until it answers, or a while later, they are neither asked for
   * nor kept: a visitor would wait for the next call as long again.
   */
  const hung = new Set<string>();
  const lost = lostCalls();
  /** A render's own call, counted once it was waited for in vain. A store that loses only these is not silent. */
  function counted<T>(asked: string, answer: IsrAnswer<T>): IsrAnswer<T> {
    if (answer instanceof Promise) {
      inTime(asked, answer).catch((error: unknown) => {
        if (waitedInVain(error)) void lost.add(answer);
      });
    }
    return answer;
  }
  /** `answer` in time, or what the page is without it. */
  async function awaited<T>(asked: string, path: string, answer: IsrAnswer<T>) {
    try {
      return await inTime(asked, answer);
    } catch (error) {
      if (waitedInVain(error)) {
        hung.add(path);
        const again = (): void => void hung.delete(path);
        Promise.resolve(answer).then(again, again);
        void pause(STORE_AGAIN_MS).then(again);
      }
      return failed(asked, path, error);
    }
  }
  function failed(asked: string, path: string | undefined, error: unknown): undefined {
    if (waitedInVain(error)) pulse.missed();
    return storeFailed(asked, path, error);
  }
  return {
    read(path) {
      if (pulse.silent() || hung.has(path)) return undefined;
      try {
        const held = store.get(path);
        return held instanceof Promise ? awaited('get', path, held) : held;
      } catch (error) {
        return failed('get', path, error);
      }
    },
    async begin(path, tags) {
      if (pulse.silent() || hung.has(path) || lost.open() >= MOST_LOST) return undefined;
      const { tagFence } = store;
      if (tagFence === undefined) {
        return {
          write: async (entry) => {
            await counted('set', store.set(entry));
            return true;
          },
        };
      }
      const entities = entitiesOf(tags);
      const sample = () =>
        counted(
          'sample',
          runToCompletion(() => tagFence.sample(entities)),
        );
      try {
        const reading = await inTime('sample', sample());
        return {
          write: (entry) =>
            counted('setIfCurrent', tagFence.setIfCurrent(entry, entities, reading)),
          current: async () => (await sample()) === reading,
        };
      } catch (error) {
        return failed('sample', path, error);
      }
    },
    async drop(path) {
      await awaited(
        'delete',
        path,
        runToCompletion(async () => store.delete(path)),
      );
    },
  };
}
