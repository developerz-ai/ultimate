// A render whose page is KEPT, for every later visitor, under a limit of its own. The visit it runs
// in decides nothing about it: a closed tab would cancel its reads, and a `load` that catches one
// answers "no rows". Nor may it run for ever, or in any number once everybody it was for has left:
// each holds a connection the visitors who stayed are waiting for.

import type { FlightJoin, SingleFlight, SingleFlightOptions } from '@ultimat3/core';
import {
  runToCompletion,
  singleFlight,
  systemClock,
  tryUseContext,
  UltimateError,
} from '@ultimat3/core';

const timedOut = (page: string, timeoutMs: number): UltimateError =>
  new UltimateError({
    code: 'X_TIMEOUT',
    cause: `${page} is kept for every visitor and did not finish rendering within ${timeoutMs}ms, so nothing of it was kept`,
    fix: 'outbound({ url, vendor, dial, deadlineMs })   // every vendor call its load makes, from @ultimat3/core/outbound; or, for a page that needs longer, call configureHttp({ requestTimeoutMs: 60_000 }) at module scope in a file under apps/*/',
    meta: { page, timeoutMs },
  });

/**
 * How many renders of one ROUTE this process finishes for nobody, and how many it refreshes behind a
 * stale page. A page slower than its visitors' patience is still made for the next one; a flood of
 * cold pages whose clients hang up is not. Low beside the 20 connections of a `web` pool, and of a
 * route rather than of the process: an upstream that hangs is one route's, and held them all.
 */
export const MAX_UNWATCHED_RENDERS = 4;

/** A render nobody waits for, by its route and when it began. */
interface Unwatched {
  readonly page: string;
  readonly route: string;
  readonly began: number;
  readonly giveWay: () => void;
}

let begun = 0;
const unwatched = new Set<Unwatched>();
/** What a render whose visitors had all left does when one more joins it. */
const joinedAgain = new WeakMap<WaitingVisitors, () => void>();

/** The pages whose last render ran out of its time; the oldest is forgotten past `MAX_OVERDUE`. */
const overdue = new Set<string>();
const MAX_OVERDUE = 1_000;

/**
 * Whether `page` ran past `floorMs` and no render of it has ended well since. Such a page goes behind
 * the others of its route wherever they share: it would hold its place to the limit again, and take it
 * back each time.
 */
export const ranOutOfTime = (page: string): boolean => overdue.has(page);

function ranOut(page: string): void {
  overdue.add(page);
  const [oldest] = overdue;
  if (overdue.size > MAX_OVERDUE && oldest !== undefined) overdue.delete(oldest);
}

const givenUp = (page: string): UltimateError =>
  new UltimateError({
    code: 'X_ABORTED',
    cause: `nobody waits for ${page} any more, and ${MAX_UNWATCHED_RENDERS} pages of its route are being finished for nobody already, so nothing of it was kept`,
    fix: 'x routes --json   # find the route, then make its load faster; this page is rendered when it is next asked for',
    meta: { page, unwatched: MAX_UNWATCHED_RENDERS },
  });

/** Everybody who waits for one kept render, by the signal of their own request. */
export type WaitingVisitors = AbortSignal[];

/**
 * What a render behind a stale answer has in their place: nobody waits for it, by design, so nobody's
 * leaving ends it, and an app that gives its requests no deadline has not given it none.
 */
export const NOBODY = 'nobody';

/** How a visitor joins the flight of a kept render: beside whoever is waiting for it already. */
export const waitingVisitor = (): FlightJoin<WaitingVisitors | undefined> => ({
  context: [tryUseContext()?.signal ?? new AbortController().signal],
  merge: (waiting, joining) => {
    if (waiting === undefined) return waiting;
    waiting.push(...(joining ?? []));
    joinedAgain.get(waiting)?.();
    return waiting;
  },
});

/**
 * The flight kept renders of one key share. One that was given up on, everybody having left, is no
 * answer for a visitor who joins it that instant: they lead a render of their own.
 */
export const keptFlight = (options: SingleFlightOptions): SingleFlight =>
  singleFlight({ ...options, signal: () => tryUseContext()?.signal });

/** Calls `left` once every visitor is gone, those who join meanwhile included. */
function whenAllLeft(waiting: WaitingVisitors, left: () => void): void {
  while (waiting.at(-1)?.aborted === true) waiting.pop();
  const last = waiting.at(-1);
  if (last === undefined) left();
  else last.addEventListener('abort', () => whenAllLeft(waiting, left), { once: true });
}

/** Whether `one` gives way before `other`: a page that ran out of its time first, else the younger. */
const goesFirst = (one: Unwatched, other: Unwatched): boolean =>
  ranOutOfTime(one.page) === ranOutOfTime(other.page)
    ? one.began > other.began
    : ranOutOfTime(one.page);

/**
 * `render` to its end, for `floorMs` or the request's own budget, whichever is longer: a render never
 * gets less than the visitor who waits for it. A request with no deadline (`requestTimeoutMs: 0`)
 * sets none here either, for as long as somebody waits.
 *
 * `waiting` is who it is for. Once all of them have left it keeps the limit it has, or gets one of
 * `floorMs` if it had none, and runs on as one of `MAX_UNWATCHED_RENDERS` of its `route`. Past those a
 * page that ran out of its time before gives way first, and of the others the one that BEGAN last,
 * whichever was left last: a page slower than its visitors' patience is left late by every one of them,
 * and by the other rule a trickle of dropped requests kept it from ever being stored. One that somebody
 * joins since is watched again. `NOBODY`: it has `floorMs` at least and an end. Omitted, it is its caller's own.
 */
export async function renderKept<T>(
  page: string,
  render: () => T | Promise<T>,
  floorMs: number,
  waiting?: WaitingVisitors | typeof NOBODY,
  route: string = page,
): Promise<T> {
  const budget = tryUseContext()?.deadlineAt ?? undefined;
  const now = systemClock.now().getTime();
  const unlimited = budget === undefined && waiting !== NOBODY;
  const timeoutMs = unlimited ? undefined : Math.max(floorMs, (budget ?? now) - now);
  const controller = new AbortController();
  const ended = Promise.withResolvers<never>();
  const end = (reason: UltimateError): void => {
    // Refused first, cancelled second: what a `load` makes of the cancelled read comes too late.
    ended.reject(reason);
    controller.abort(reason);
  };
  const late = setTimeout(() => ranOut(page), floorMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const endIn = (ms: number): void => {
    timer = setTimeout(() => end(timedOut(page, ms)), ms);
  };
  if (timeoutMs !== undefined) endIn(timeoutMs);
  let settled = false;
  begun += 1;
  const place: Unwatched = { page, route, began: begun, giveWay: () => end(givenUp(page)) };
  if (Array.isArray(waiting)) {
    const left = (): void => {
      if (settled) return;
      if (timer === undefined) endIn(floorMs);
      unwatched.add(place);
      const ours = [...unwatched].filter((one) => one.route === route);
      if (ours.length <= MAX_UNWATCHED_RENDERS) return;
      const first = ours.reduce((a, b) => (goesFirst(b, a) ? b : a));
      unwatched.delete(first);
      first.giveWay();
    };
    joinedAgain.set(waiting, () => {
      if (!unwatched.delete(place)) return;
      if (timeoutMs === undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      whenAllLeft(waiting, left);
    });
    whenAllLeft(waiting, left);
  }
  const run = async (): Promise<T> => {
    // Everybody can have left before it starts, and a read begun under a dead signal is not cancelled.
    controller.signal.throwIfAborted();
    return await render();
  };
  try {
    const deadlineAt = timeoutMs === undefined ? undefined : now + timeoutMs;
    const made = await Promise.race([
      runToCompletion(run, { signal: controller.signal, deadlineAt }),
      ended.promise,
    ]);
    overdue.delete(page);
    return made;
  } finally {
    settled = true;
    unwatched.delete(place);
    clearTimeout(late);
    clearTimeout(timer);
  }
}

/** A place for a refresh of `page`, by what gives it back; `undefined` when its route has none free. */
export type TakePlace = (page: string) => (() => void) | undefined;

/**
 * The places of the renders behind a stale answer. A crowd on four hundred stale pages held every
 * connection of the pool, so a route has `MAX_UNWATCHED_RENDERS` of them, and past those the stale page is
 * answered and the next visitor asks again. A place is held until its render ENDS, which every render
 * does (`renderKept`): one that a bust has made void still reads.
 */
export function refreshPlaces(routeOf: (page: string) => string): TakePlace {
  const held = new Set<{ readonly page: string; readonly route: string }>();
  return (page) => {
    const place = { page, route: routeOf(page) };
    const ours = [...held].filter((one) => one.route === place.route);
    if (ours.length >= MAX_UNWATCHED_RENDERS) return undefined;
    // One of them, no more, is for pages that ran out of their time: eight that hang would hold all four
    // and take them back at each deadline.
    if (ranOutOfTime(page) && ours.some((one) => ranOutOfTime(one.page))) return undefined;
    held.add(place);
    return () => {
      held.delete(place);
    };
  };
}
