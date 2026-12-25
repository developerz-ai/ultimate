/**
 * What the busts ask of the store, and how it is known whether it answers at all. Giving up on a call
 * frees nothing: a store that hangs keeps the connection, and a process has 256 for everything it fetches,
 * its vendors and webhooks too. So there is one question for everybody, and the rest is counted.
 */

import { runToCompletion } from '@ultimat3/core';
import {
  inTime,
  lostCalls,
  noAnswer,
  pause,
  STORE_AGAIN_MS,
  STORE_ANSWER_MS,
  waitedInVain,
} from './render-isr-keep';
import type { IsrAnswer, IsrStore } from './render-isr-store';

/**
 * How many questions may go unanswered before the next waits a minute. A question nobody waits for any more
 * keeps its connection still, for the five minutes a `fetch` has, and a store may be silent for a day.
 */
const QUESTIONS_AT_FIRST = 8;
const STORE_AGAIN_LATER_MS = 60_000;

export interface StorePulse {
  /** It did not answer when it was last asked: until it does, no visitor asks it for a page and no bust. */
  silent(): boolean;
  /** How often it has been found silent: what went unanswered before that was the store's trouble. */
  outages(): number;
  /** Somebody waited in vain. A question finds out whether the store is silent, or that one page. */
  missed(): void;
  /** Settles with the question being asked, if one is; `undefined`, and no wait, if none is. */
  known(): Promise<unknown> | undefined;
  /** Whether it answers a question now, and not with a refusal. While it is silent: the next one due. */
  answers(): Promise<boolean>;
}

/** A key no page has: what the store is asked to find out whether it answers at all. */
const NOBODYS_PAGE = 'x-does-the-store-answer';

/**
 * One question at a time for everybody, asked by a loop that begins with the controller: so it runs in no
 * visitor's request, and never from the page that did not come, which may be that one object's trouble.
 */
export function storePulse(store: Pick<IsrStore, 'get'>): StorePulse {
  let silent = false;
  let outages = 0;
  let asking = false;
  let unanswered = 0;
  let wanted = Promise.withResolvers<void>();
  let said = Promise.withResolvers<boolean>();
  /** A question nobody waits for any more was answered after all. */
  let late = Promise.withResolvers<void>();

  async function question(): Promise<boolean> {
    unanswered += 1;
    const answer = (async () => runToCompletion(() => store.get(NOBODYS_PAGE)))().then(
      () => true,
      // A refusal is an answer: it costs a visitor nothing to be told.
      () => false,
    );
    void answer.then(() => {
      unanswered -= 1;
      late.resolve();
    });
    try {
      const well = await inTime('get', answer);
      silent = false;
      return well;
    } catch {
      if (!silent) outages += 1;
      silent = true;
      return false;
    }
  }
  async function watch(): Promise<void> {
    for (;;) {
      await wanted.promise;
      late = Promise.withResolvers();
      const well = await question();
      if (!silent) {
        wanted = Promise.withResolvers();
        asking = false;
      }
      const told = said;
      said = Promise.withResolvers();
      told.resolve(well);
      if (!silent) continue;
      const later = unanswered < QUESTIONS_AT_FIRST ? STORE_AGAIN_MS : STORE_AGAIN_LATER_MS;
      await Promise.race([pause(later), late.promise]);
    }
  }
  void watch();

  const missed = (): void => {
    asking = true;
    wanted.resolve();
  };
  return {
    silent: () => silent,
    outages: () => outages,
    missed,
    known: () => (asking && !silent ? said.promise : undefined),
    answers() {
      missed();
      return said.promise;
    },
  };
}

/** How many calls all busts together wait for at once, a request each. The next has its turn after them. */
export const AT_ONCE = 32;

/**
 * And how many they may have open: those, and the ones waited for in vain. A store that hangs answers no
 * call and frees no connection, and a process has 256 for everything it fetches.
 */
const MOST_OPEN = 64;

export interface StoreCalls {
  /**
   * One call, a request of the store, by the `name` of the page or the fence it is about. Refused without
   * one while the store is silent, has `name` to answer for still, or has too much of ours already. Made
   * before the first await when there is room.
   */
  ask<T>(asked: string, name: string, call: () => IsrAnswer<T>, waitMs?: number): Promise<T>;
  /** Whether `name` was asked for in vain within the last minute, the store answering all the rest. */
  isHung(name: string): boolean;
  /** `heard` with every call the store has done, whoever made it; answers how to stop. */
  listen(heard: () => void): () => void;
}

export function storeCalls(pulse: StorePulse): StoreCalls {
  let waited = 0;
  const lost = lostCalls();
  const turns: (() => void)[] = [];
  /**
   * What was asked for in vain, a page or a fence, by which call and in which outage. The store answering
   * all the rest, it is asked for again once that is answered, or a minute later: it may be the connection
   * that died, and a page nobody marks stays fresh in the store for whoever did not hear the bust.
   */
  const hung = new Map<string, { readonly outage: number; readonly call: IsrAnswer<unknown> }>();
  const isHung = (name: string): boolean => hung.get(name)?.outage === pulse.outages();
  const listening = new Set<() => void>();

  async function ask<T>(
    asked: string,
    name: string,
    call: () => IsrAnswer<T>,
    waitMs?: number,
  ): Promise<T> {
    if (waited < AT_ONCE) waited += 1;
    // The place is handed over, not given back.
    else await new Promise<void>((turn) => turns.push(turn));
    try {
      const question = pulse.known();
      if (question !== undefined) await question;
      if (pulse.silent() || isHung(name) || lost.open() > MOST_OPEN - AT_ONCE) {
        throw noAnswer(asked, STORE_ANSWER_MS);
      }
      const answer = call();
      try {
        const said = await inTime(asked, answer, waitMs);
        for (const heard of listening) heard();
        return said;
      } catch (error) {
        if (waitedInVain(error)) loseSightOf(name, answer);
        throw error;
      }
    } finally {
      const next = turns.shift();
      if (next === undefined) waited -= 1;
      else next();
    }
  }
  function loseSightOf(name: string, answer: IsrAnswer<unknown>): void {
    pulse.missed();
    hung.set(name, { outage: pulse.outages(), call: answer });
    void Promise.race([lost.add(answer), pause(STORE_AGAIN_LATER_MS)]).then(() => {
      if (hung.get(name)?.call === answer) hung.delete(name);
    });
  }

  return {
    ask,
    isHung,
    listen(heard) {
      listening.add(heard);
      return () => void listening.delete(heard);
    },
  };
}
