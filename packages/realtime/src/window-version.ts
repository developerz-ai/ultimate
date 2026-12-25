// Which rows a live window shows, by name. A window has one version at a time, and a page on it holds
// that one or is behind. The change position cannot say which: a read returns what is committed, and
// the change that tells of it may still be on its way, so two reads at one position differ.

import { uuidV7 } from '@ultimat3/core';
import type { ResumeSource } from './cursor';
import type { LiveRow } from './json';
import type { QueryEntry } from './query-window';
import type { ReadPlaces } from './read-places';

/** Who numbers the versions of one node's windows: one count for all, so it tells of none of them. */
export class WindowVersions {
  /** This registry's own: a version of any other is not one of these. */
  readonly mark = uuidV7().slice(-12);
  #last = 0;

  next(): number {
    this.#last += 1;
    return this.#last;
  }
}

/** What a node keeps of a window beside its entry. */
export interface WindowState {
  /** Moves with `rows`, by `moveRows` alone. */
  version: number;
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
  const state: WindowState = { version: versions.next(), arriving: 0, versions, byRead, places };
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
  return `${lsn}~${versions.mark}.${(version ?? now).toString(36).padStart(9, '0')}`;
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

/** What is retained for `entry` begins with the window as it stands: what moved it was not kept. */
export function floorHere(source: ResumeSource, entry: QueryEntry): void {
  // A bare position is refused itself: a cursor at it may be from before the window moved there.
  source.floorAt?.(entry.qid, placeOf(entry), { exclusive: !stateOf(entry).byRead });
}
