// `await until(() => done)`: wait for what a test is about, in place of a guessed number of ticks or
// a sleep. Turns of the event loop first, so work already queued costs no time, then a look every
// few milliseconds; the bound is counted in looks because this package freezes `Date.now()`.

import { expect } from 'bun:test';
import { assert, renderCauseValue, stringField } from '@ultimat3/core';
import { retryUntil } from './retry';

export interface UntilOptions {
  /** The whole wait, in milliseconds. Under bun's 5 s for one test, so this failure is the one read. */
  readonly timeout?: number | undefined;
}

type Falsy = false | 0 | 0n | '' | null | undefined;

type Look<T> = { readonly value: T } | { readonly thrown: unknown } | { readonly pending: true };

const DEFAULT_TIMEOUT_MS = 2_000;
const INTERVAL_MS = 10;
/** Looks a turn of the event loop apart before the first timed one. */
const TURNS = 20;
const SHOWN_CHARS = 160;

const after = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const short = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > SHOWN_CHARS ? `${line.slice(0, SHOWN_CHARS)}…` : line;
};

const seen = (look: Look<unknown>): string => {
  if ('pending' in look) return 'the check itself never answered';
  if ('value' in look) return `it last answered ${renderCauseValue(look.value)}`;
  const said = stringField(look.thrown, 'message') ?? renderCauseValue(look.thrown);
  return `it last threw: ${short(Bun.stripANSI(said))}`;
};

/**
 * The check's first truthy answer. A throw is "not yet", so an assertion can be the check; one that
 * never holds fails the test with the check's own text and what it last answered or threw.
 */
export async function until<T>(
  check: () => T | PromiseLike<T>,
  options: UntilOptions = {},
): Promise<Exclude<Awaited<T>, Falsy>> {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
  assert(
    Number.isFinite(timeout) && timeout >= 0,
    `until() was given a timeout of ${String(timeout)}, which is no number of milliseconds`,
    'until(() => done, { timeout: 2000 })   # the whole wait; 0 is one look',
  );
  const ask = async (): Promise<Look<Awaited<T>>> => {
    try {
      return { value: await check() };
    } catch (thrown) {
      return { thrown };
    }
  };
  /** One look, itself bounded: a check that hangs ends the wait, and its timer ends with the look. */
  const look = async (): Promise<Look<Awaited<T>>> => {
    const hung = Promise.withResolvers<Look<Awaited<T>>>();
    const timer = setTimeout(() => hung.resolve({ pending: true }), timeout);
    try {
      return await Promise.race([ask(), hung.promise]);
    } finally {
      clearTimeout(timer);
    }
  };
  let turns = 0;
  const outcome = await retryUntil(
    look,
    (last) => 'pending' in last || ('value' in last && Boolean(last.value)),
    { timeout: timeout + TURNS * INTERVAL_MS, interval: INTERVAL_MS },
    (ms) => {
      turns += 1;
      return turns <= TURNS ? nextTurn() : after(ms);
    },
  );
  if ('value' in outcome.last && outcome.last.value) {
    return outcome.last.value as Exclude<Awaited<T>, Falsy>;
  }
  return expect.unreachable(
    `until(${short(String(check))}) did not hold within ${timeout}ms (${outcome.attempts} looks): ${seen(outcome.last)}`,
  );
}
