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
/** And once it has not answered that either: each time costs a connection for as long as `LOST_MS`. */
export const STORE_AGAIN_LATER_MS = 60_000;
/**
 * How many go unanswered before the next waits a minute: one nobody waits for any more keeps its connection
 * still, for the five minutes a `fetch` has, and a store may be silent for a day.
 */
const TRIES_AT_FIRST = 8;
/** How long before a store is asked again after so many `tries` in vain. */
export const againAfter = (tries: number): number =>
  tries < TRIES_AT_FIRST ? STORE_AGAIN_MS : STORE_AGAIN_LATER_MS;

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
export const LOST_MS = 300_000;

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

/**
 * How many lost calls visitors leave open before their number counts, of their reads and again of what
 * their renders ask. Half of what is left may be begun before the store has answered one: 40, and after an
 * outage fewer. What was under way when it stopped answering is not theirs to choose, and comes on top.
 */
const MOST_LOST = 80;
/**
 * Past so many the pages that were lost before are asked for one at a time, and after one more is lost not
 * for a minute: pages that hang leave the rest to the others.
 */
const MOST_LOST_AGAIN = 72;
/** What may be begun before an answer whatever was lost: calls that are answered cost no connection. */
const A_FEW = 2;

/** The calls of one kind: `get`, or `sample`. */
interface Calls {
  /** Begun since the store answered one, those given up on among them. */
  unheard: number;
  waited: number;
  /** How often it was tried again since, and whether that is due. */
  tries: number;
  due: boolean;
  readonly turns: Set<() => void>;
}

/**
 * What visitors ask, counted by what comes back. A store that answered a call is asked by everybody,
 * whatever it lost before: its dead connections stay counted, and nobody waits for them.
 */
function visitorCalls() {
  const lost = lostCalls();
  const kinds = new Map<string, Calls>();
  /** Not asked for now: a visitor would wait for the next call as long again. */
  const hung = new Set<string>();
  /** By kind and page: its last call was given up on, and no other has been answered since. */
  const lostLately = new Set<string>();
  /** One of those is asked for at a time. */
  let again = 0;

  /** How many of one kind may be under way: any number, but for a while after a loss past `MOST_LOST`. */
  let atOnce = Number.POSITIVE_INFINITY;
  let losses = 0;

  function callsOf(asked: string): Calls {
    const calls = kinds.get(asked) ?? {
      unheard: 0,
      waited: 0,
      tries: 0,
      due: false,
      turns: new Set(),
    };
    kinds.set(asked, calls);
    return calls;
  }
  const room = (): number => Math.max(A_FEW, Math.ceil((MOST_LOST - lost.open()) / 2));
  const full = (calls: Calls): boolean => calls.unheard >= room() || calls.waited >= atOnce;
  /** All were lost, so there is no answer to wait for. */
  const closed = (calls: Calls): boolean => full(calls) && calls.waited === 0;
  function count(calls: Calls): void {
    calls.unheard += 1;
    calls.waited += 1;
  }
  function next(calls: Calls): void {
    for (const turn of calls.turns) {
      if (full(calls)) return;
      calls.turns.delete(turn);
      count(calls);
      turn();
    }
  }
  function heard(calls: Calls): void {
    calls.unheard = 0;
    calls.tries = 0;
    next(calls);
  }
  /**
   * All were lost. It may have been the connections: as many as there is room for go again at once, which
   * uses up a pool of dead ones. Those lost too, it is the store, and one at a time finds out.
   */
  function tryAgain(calls: Calls): void {
    if (calls.due || atOnce === 0) return;
    calls.tries += 1;
    if (calls.tries === 1) {
      calls.unheard = 0;
      next(calls);
      return;
    }
    calls.due = true;
    void pause(againAfter(calls.tries)).then(() => {
      calls.due = false;
      calls.unheard = Math.min(calls.unheard, room() - 1);
      next(calls);
    });
  }
  /**
   * One more was lost past `MOST_LOST`. A store that answers for some and never for the rest would be left
   * with ever more of them: nothing is begun for a while, then a few at once, until none of those is lost.
   */
  async function rest(): Promise<void> {
    losses += 1;
    const since = losses;
    const steps = [
      [0, STORE_AGAIN_MS],
      [A_FEW, 2 * STORE_ANSWER_MS],
      [Number.POSITIVE_INFINITY, 0],
    ] as const;
    for (const [most, ms] of steps) {
      atOnce = most;
      for (const calls of kinds.values()) {
        // One of them may find out whether the store is back.
        calls.unheard = Math.min(calls.unheard, room() - 1);
        next(calls);
      }
      await pause(ms);
      if (since !== losses) return;
    }
  }
  /** Not a mere question: where all were lost it has them tried again, which may make the room. */
  function openedFor(calls: Calls): boolean {
    // Calls of another kind may have taken the room since the last of these was lost.
    if (closed(calls)) tryAgain(calls);
    return !closed(calls);
  }
  function hold(path: string, ends: Promise<unknown>): void {
    // Lost by two at once, the first of them says how long.
    if (hung.has(path)) return;
    hung.add(path);
    void ends.then(() => hung.delete(path));
  }
  function loseSightOf(call: string, path: string, answer: Promise<unknown>): void {
    const answered = lost.add(answer);
    if (lost.open() > MOST_LOST) void rest();
    const later = lostLately.has(call) ? STORE_AGAIN_LATER_MS : STORE_AGAIN_MS;
    hold(path, Promise.race([answered, pause(later)]));
    lostLately.add(call);
    void Promise.race([answered, pause(LOST_MS)]).then(() => lostLately.delete(call));
  }
  async function counted<T>(calls: Calls, asked: string, path: string, answer: Promise<T>) {
    const call = `${asked} ${path}`;
    const repeats = lostLately.has(call) ? 1 : 0;
    again += repeats;
    try {
      const said = await inTime(asked, answer);
      lostLately.delete(call);
      heard(calls);
      return said;
    } catch (error) {
      if (waitedInVain(error)) {
        loseSightOf(call, path, answer);
        // Past so many the next of the pages lost before waits a minute.
        if (repeats === 1 && lost.open() > MOST_LOST_AGAIN) {
          again += 1;
          void pause(STORE_AGAIN_LATER_MS).then(() => {
            again -= 1;
          });
        }
      }
      // A refusal is an answer.
      else heard(calls);
      throw error;
    } finally {
      again -= repeats;
      calls.waited -= 1;
      if (closed(calls)) tryAgain(calls);
      else next(calls);
    }
  }
  /** After an answer to somebody else, or not at all. */
  async function inTurn<T>(calls: Calls, asked: string, path: string, call: () => IsrAnswer<T>) {
    const turn = Promise.withResolvers<void>();
    const go = (): void => {
      clearTimeout(timer);
      turn.resolve();
    };
    const timer = setTimeout(() => {
      calls.turns.delete(go);
      turn.reject(noAnswer(asked, STORE_ANSWER_MS));
    }, STORE_ANSWER_MS);
    calls.turns.add(go);
    try {
      await turn.promise;
    } catch (error) {
      // Its visitor has waited once: not for the next call of the same page as well.
      hold(path, pause(STORE_AGAIN_MS));
      throw error;
    }
    return counted(calls, asked, path, (async () => call())());
  }
  return {
    isHung: (path: string): boolean => hung.has(path),
    /** Whether each of these may be `asked` about `path` now. Has a kind that was given up on tried again. */
    may(path: string, ...asked: readonly string[]): boolean {
      if (hung.has(path)) return false;
      const noRepeatUnderWay = again === 0;
      return asked.every(
        (one) => openedFor(callsOf(one)) && (noRepeatUnderWay || !lostLately.has(`${one} ${path}`)),
      );
    },
    /** One call about `path`, answered in time or refused. */
    ask<T>(asked: string, path: string, call: () => IsrAnswer<T>): IsrAnswer<T> {
      const calls = callsOf(asked);
      if (closed(calls)) throw noAnswer(asked, STORE_ANSWER_MS);
      if (full(calls)) return inTurn(calls, asked, path, call);
      const answer = call();
      // `memoryIsrStore` has answered already.
      if (!(answer instanceof Promise)) return answer;
      count(calls);
      return counted(calls, asked, path, answer);
    },
  };
}

/** How many read one page at once. Two, so that one slow answer does not keep all its visitors. */
const READS_OF_ONE = 2;

interface PageReads {
  open: number;
  /** Settles when the first of them ends. */
  ended: ReturnType<typeof Promise.withResolvers<void>>;
  /** The one that begins then. */
  next: Promise<IsrEntry | undefined> | undefined;
}

/**
 * `read`, shared by a crowd on one page: one that hangs would cost a connection for each of them. Past
 * `READS_OF_ONE` a visitor waits for the next read: one that begins after they came, never one under way,
 * whose copy may be of before a write they know of. It has its own 2 s, for a store that is slow and well.
 * What they wait for ends as well: `read` is given up on in time (`visitorCalls`), whatever the store does.
 */
function sharedReads(read: (path: string) => IsrAnswer<IsrEntry | undefined>) {
  const pages = new Map<string, PageReads>();
  const leave = (path: string, page: PageReads): void => {
    if (page.open === 0 && page.next === undefined) pages.delete(path);
  };
  function begin(path: string): IsrAnswer<IsrEntry | undefined> {
    const answer = read(path);
    if (!(answer instanceof Promise)) return answer;
    const page = pages.get(path) ?? {
      open: 0,
      ended: Promise.withResolvers<void>(),
      next: undefined,
    };
    pages.set(path, page);
    page.open += 1;
    const end = (): void => {
      page.open -= 1;
      const { ended } = page;
      page.ended = Promise.withResolvers();
      ended.resolve();
      leave(path, page);
    };
    answer.then(end, end);
    return answer;
  }
  return (path: string): IsrAnswer<IsrEntry | undefined> => {
    const page = pages.get(path);
    if (page === undefined || (page.next === undefined && page.open < READS_OF_ONE)) {
      return begin(path);
    }
    page.next ??= page.ended.promise.then(() => {
      page.next = undefined;
      // For all who wait, so not in the request of the first of them.
      const answer = runToCompletion(async () => begin(path));
      leave(path, page);
      return answer;
    });
    return page.next;
  };
}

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
  const reads = visitorCalls();
  const renders = visitorCalls();
  function failed(asked: string, path: string, error: unknown): undefined {
    if (waitedInVain(error)) pulse.missed();
    return storeFailed(asked, path, error);
  }
  const mayRead = (path: string): boolean => !pulse.silent() && reads.may(path, 'get');
  // Asked again here: the page may have been found to hang while a read of it waited for another.
  const read = sharedReads((path) =>
    mayRead(path) ? reads.ask('get', path, () => store.get(path)) : undefined,
  );
  /** Not after a read in vain either: its visitor has waited once. */
  const mayAsk = (path: string, ...asked: readonly string[]): boolean =>
    !pulse.silent() && !reads.isHung(path) && renders.may(path, ...asked);
  /** What the store says in the end, however late: a write nobody waits for any more may land. */
  function atLast<T>(asked: string, path: string, call: () => IsrAnswer<T>): Promise<T> {
    const said = Promise.withResolvers<T>();
    const making = async (): Promise<T> =>
      renders.ask(asked, path, () => {
        const answer = call();
        said.resolve(answer);
        return answer;
      });
    // Heard only if it was never made, or threw: otherwise `said` is the store's already.
    making().catch(said.reject);
    return said.promise;
  }
  return {
    read(path) {
      if (!mayRead(path)) return undefined;
      try {
        const held = read(path);
        if (!(held instanceof Promise)) return held;
        return held.catch((error: unknown) => failed('get', path, error));
      } catch (error) {
        return failed('get', path, error);
      }
    },
    async begin(path, tags) {
      if (!mayAsk(path, 'sample', 'set')) return undefined;
      const { tagFence } = store;
      if (tagFence === undefined) {
        return {
          write: async (entry) => {
            await atLast('set', path, () => store.set(entry));
            return true;
          },
        };
      }
      const entities = entitiesOf(tags);
      const sample = () => runToCompletion(async () => tagFence.sample(entities));
      try {
        const reading = await renders.ask('sample', path, sample);
        return {
          write: (entry) =>
            atLast('set', path, () => tagFence.setIfCurrent(entry, entities, reading)),
          // Asked by the busts, in a place of theirs.
          current: async () => (await sample()) === reading,
        };
      } catch (error) {
        return failed('sample', path, error);
      }
    },
    async drop(path) {
      if (!mayAsk(path, 'delete')) return;
      const drop = () => runToCompletion(async () => store.delete(path));
      try {
        await renders.ask('delete', path, drop);
      } catch (error) {
        failed('delete', path, error);
      }
    },
  };
}
