// A change the bus will not take. NO ROW, TENANT OR TABLE MAY STOP THE FEED: one refused on every
// run held back every change behind it, of every tenant, while the slot kept their WAL. So it is
// offered whole, then with nothing left to refuse, and then it is passed over: each node is told it
// missed something and reads again, which is what a change is for.

import { isUltimateError, logger, renderThrowable } from '@ultimat3/core';
import type { ChangeEvent } from './changefeed';
import { busAway } from './replicator-publish';

/** Refusals of one change by a bus that is up, before it goes out with nothing left to refuse. */
const STUCK_AFTER = 2;

const utf8 = new TextEncoder();

/** What it weighs, for a log line; a row that cannot be written as JSON weighs nothing known. */
function weightOf(change: ChangeEvent): number | undefined {
  try {
    return utf8.encode(JSON.stringify(change)).length;
  } catch {
    return undefined;
  }
}

const tables = new Set<string>();

/** For a test: what was said is forgotten. */
export const forgetRefused = (): void => tables.clear();

/** Once per table: a tenant writing every second is one line. The size, and never a value. */
export function saySkipped(change: ChangeEvent, thrown: unknown): void {
  const { table } = change;
  if (tables.has(table)) return;
  tables.add(table);
  const bytes = weightOf(change);
  const why = isUltimateError(thrown) ? thrown.code : 'an error with no code';
  logger.error('realtime.change_skipped', {
    cause: `the bus refused a change to "${table}" (${bytes ?? 'unknown'} bytes) every time it was offered, without its row too (${why}), so it was passed over and every node reads its lists again`,
    fix: 'x doctor --json   # is the bus reachable, and allowed to publish under x.change.>',
    table,
    bytes,
  });
}

/** The change a run could not publish, kept until one goes out or is passed over. */
export class RefusedChange {
  #held: { table: string; lsn: string; error: string; times: number; stuck: number } | null = null;

  get owed(): boolean {
    return this.#held !== null;
  }

  /** The bus was up and refused this change run after run: it is the change it will not take. */
  stuck(change: ChangeEvent): boolean {
    return this.#held?.lsn === change.lsn && this.#held.stuck >= STUCK_AFTER;
  }

  /** `live` is false for a run that ended under the publish: that says nothing about the change. */
  refused(change: ChangeEvent, thrown: unknown, live: boolean): void {
    const { table, lsn } = change;
    const last = this.#held?.lsn === lsn ? this.#held : { times: 0, stuck: 0 };
    this.#held = {
      table,
      lsn,
      error: renderThrowable(thrown),
      times: last.times + 1,
      stuck: busAway(thrown) ? 0 : last.stuck + (live ? 1 : 0),
    };
  }

  clear(): void {
    this.#held = null;
  }

  /** What `stats().failure` says while a change keeps being refused: which one, and how often. */
  describe(reason: string): string {
    if (this.#held === null) return reason;
    const { table, lsn, times, error } = this.#held;
    return `${table} at lsn ${lsn} could not be published (${times} time(s) in a row): ${error}`;
  }
}
