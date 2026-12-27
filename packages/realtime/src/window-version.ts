// Which rows a live window shows, by name. A window has one version at a time, and a page on it holds
// that one or is behind. The change position cannot say which: a read returns what is committed, and
// the change that tells of it may still be on its way, so two reads at one position differ.

import { type Clock, systemClock, uuidV7 } from '@ultimat3/core';
import { CURSOR_ID_LIMIT, type LiveCursor, type ResumeSource } from './cursor';
import type { LiveRow } from './json';
import type { QueryEntry } from './query-window';
import type { ReadPlaces } from './read-places';
import { recordOf } from './window-diff';

/**
 * Who numbers the versions of one node's windows: by the microsecond on a clock that never goes back,
 * so a later one is greater, and two of them tell a page the time between and not a count of what moved.
 * But for one instant: windows that move in the same microsecond are numbered on from it, whoever's they
 * are. Not by the millisecond, which a write that moves many windows would outrun. The position before a
 * version is the database's, and goes on with all that is written. A node that starts again has another
 * mark, and its numbers are compared with none of these.
 */
export class WindowVersions {
  /** This registry's own: a version of any other is not one of these. */
  readonly mark = uuidV7().slice(-12);
  readonly #clock: Clock;
  /** Where that clock stood at zero: a page is told the time, and not how long this node has run. */
  readonly #epoch: number;
  #last = 0;

  constructor(clock: Clock = systemClock) {
    this.#clock = clock;
    this.#epoch = clock.now().getTime() - clock.monotonic();
  }

  next(): number {
    const now = Math.floor((this.#epoch + this.#clock.monotonic()) * 1_000);
    this.#last = Math.max(this.#last + 1, now);
    return this.#last;
  }
}

/** Microseconds since 1970 in base 36: as many digits as they have until 2085, so they sort as text. */
const VERSION_DIGITS = 10;

/** What a node keeps of a window beside its entry. */
export interface WindowState {
  /** Moves with `rows`, by `moveRows` alone. */
  version: number;
  /**
   * The version up to which what is retained tells of every move. Behind `version` between a read and
   * its patches being kept, so this is the one a page that was sent retained patches is level with.
   */
  retained: number;
  /** Subscribes on their way to it: read for, and not seated yet. The window is kept for them. */
  arriving: number;
  readonly versions: WindowVersions;
  /**
   * Whether its rows are read on every change. They may then be ahead of its position, so a cursor
   * names the version too. One patched from the changes themselves stands exactly where it says.
   */
  readonly byRead: boolean;
  /** The node's, one for every window of it. Without it a read starts when it is asked for. */
  readonly places: ReadPlaces | undefined;
}

/** Rows out of a window, and the version and place they are of. */
export interface Standing {
  readonly rows: readonly LiveRow[];
  readonly version: number;
  readonly lsn: string;
}

const states = new WeakMap<QueryEntry, WindowState>();

/** The state of `entry`: what `adoptWindow` gave it, else its own for as long as it lives. */
export function stateOf(entry: QueryEntry): WindowState {
  return states.get(entry) ?? adoptWindow(entry, new WindowVersions(), undefined);
}

/** Makes `entry` a window of the node `versions` and `places` are of. */
export function adoptWindow(
  entry: QueryEntry,
  versions: WindowVersions,
  places: ReadPlaces | undefined,
): WindowState {
  const byRead = entry.matcher.byRead === true;
  const version = versions.next();
  const state = { version, retained: version, arriving: 0, versions, byRead, places };
  states.set(entry, state);
  return state;
}

/** The one writer of a window's rows, so none are replaced without its version saying so. */
export function moveRows(entry: QueryEntry, rows: readonly LiveRow[], moved: boolean): void {
  entry.rows = rows;
  const state = stateOf(entry);
  if (moved) state.version = state.versions.next();
}

/**
 * Where a page that holds `entry` at `version` stands, as its cursor and its frames spell it: the
 * change position, and for a window that is read the version, which sorts after every other at that
 * position and before every later one.
 */
export function placeOf(entry: QueryEntry, lsn = entry.lsn, version?: number): string {
  const { byRead, versions, version: now } = stateOf(entry);
  if (!byRead) return lsn;
  return `${lsn}~${versions.mark}.${(version ?? now).toString(36).padStart(VERSION_DIGITS, '0')}`;
}

/** The rows of `entry` as they stand, and where that is. */
export const standing = (entry: QueryEntry): Standing => ({
  rows: entry.rows,
  version: stateOf(entry).version,
  lsn: placeOf(entry),
});

/** Whether a cursor at `place` may be sent what the window retained since: it names a version here. */
export function isPlaceHere(entry: QueryEntry, place: string): boolean {
  const { byRead, versions } = stateOf(entry);
  return !byRead || place.includes(`~${versions.mark}.`);
}

/**
 * Whether the rows here hold every change that a cursor of another node, at `place`, had. One minted
 * before its node had heard of any names no position, and so does not say how new its rows are.
 */
export function reaches(entry: QueryEntry, place: string): boolean {
  const [position = ''] = place.split('~');
  return position !== '' && !position.startsWith('!') && entry.lsn >= position;
}

/**
 * Whether `rows` hold one that a cursor of another node, at this very position, does not: it was taken
 * from the page there or is new here, and which of the two only a read can say. Rows that are the same
 * by name, as they are when a deploy moves every page, cost none: another value or another order is of a
 * change still on its way here, and told with it. The order of a cursor's own names says nothing: one
 * that was moved on by patches has them as they came.
 */
export function revives(
  entry: QueryEntry,
  { lsn, ids }: LiveCursor,
  rows: readonly LiveRow[],
): boolean {
  if (isPlaceHere(entry, lsn) || lsn.split('~')[0] !== entry.lsn) return false;
  const left = new Set(ids);
  // A cursor names no more than these.
  return rows.slice(0, CURSOR_ID_LIMIT).some((row) => !left.has(recordOf(row, entry.rowKey)));
}

/** What is retained for `entry` tells of every move of it up to `version`. */
export function retainedTo(entry: QueryEntry, version = stateOf(entry).version): void {
  const state = stateOf(entry);
  state.retained = Math.max(state.retained, version);
}

/** What is retained for `entry` begins with the window as it stands: what moved it was not kept. */
export function floorHere(source: ResumeSource, entry: QueryEntry): void {
  retainedTo(entry);
  // It stands at no position yet, and a version alone sorts after every one there is: as a floor it
  // would refuse them all. What is retained next begins with itself.
  if (entry.lsn === '') source.forget?.(entry.qid);
  // A bare position is refused itself: a cursor at it may be from before the window moved there.
  else source.floorAt?.(entry.qid, placeOf(entry), { exclusive: !stateOf(entry).byRead });
}
