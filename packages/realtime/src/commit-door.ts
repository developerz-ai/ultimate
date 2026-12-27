// A change is told as its commit is written, and a read sees the commit a moment later: when the
// backend has left its transaction, which behind a synchronous standby is after the standby answered.
// A live window is READ on a change, so the change waits here until a read would hold it, and what a
// read may claim (`LiveQueryRegistry.lastLsn`) is only ever what went through.

import type { SeenCommits } from '@ultimat3/query';
import type { ChangeEvent } from './changefeed';
import type { DependencyFailures } from './failure-report';
import { LOST_READ_MS } from './read-places';
import { policyDelay, type ReconnectBackoff, type Scheduler } from './thundering-herd';

/** Between two questions while a commit is not seen yet. */
const ASK_AGAIN: ReconnectBackoff = { base: 2, max: 500, factor: 2, jitter: 'none' };

/**
 * The longest a change holds back those behind it. Past it the change goes on, and the windows over
 * its table are read once more when its commit is seen after all.
 */
export const COMMIT_HOLD_MS = 1_000;

/**
 * When all is read again after changes were missed, from the last of them on. No answer says that the
 * commits behind them are seen: `pg_current_snapshot()` leaves out a transaction that runs and is numbered
 * above every one that is over. So it is a second, and then as long as a standby may be silent before the
 * primary gives it up (`wal_sender_timeout`, 60 s). One held for longer is shown with the next change.
 */
export const MISSED_READS_MS: readonly number[] = [COMMIT_HOLD_MS, 10_000, 65_000];

/**
 * What the door keeps of changes that wait, in characters as JSON with `CHANGE_COST` for each. The table of
 * one that comes when that is full is read instead: when the first of those that wait goes on, and when the
 * commit is seen.
 */
export const MAX_HELD = 32 * 1024 * 1024;

/** What a change costs beside its rows. */
const CHANGE_COST = 1_000;

/** A question unanswered for this long is asked anew: its connection may be gone. */
const ASK_DEADLINE_MS = 5_000;

/**
 * Questions out at once, given up ones among them: each is a connection until it is over. One that never
 * is counts for `LOST_READ_MS`, as a read does, and what it says later is not heard.
 */
const MAX_OUT = 2;

/** What a change no window reads waits before it is asked about: a busy log table is one question. */
const UNREAD_WAIT_MS = 50;

/** Transactions remembered as late. One is a connection of the database waiting on its commit. */
const MAX_LATE = 10_000;

export interface CommitDoorDeps {
  /** How to ask which commits a read begun now would hold. `undefined`: nobody can say. */
  readonly reader: () => (() => Promise<SeenCommits>) | undefined;
  /** Whether a window reads `table` now. */
  readonly read: (table: string) => boolean;
  readonly pass: (change: ChangeEvent) => Promise<number>;
  /** Commits on these tables, or on any (`null`), are seen now; their changes went on before, or never came. */
  readonly late: (tables: ReadonlySet<string> | null) => void;
  readonly failures: DependencyFailures;
  readonly schedule: Scheduler;
  /** Milliseconds that only grow. */
  readonly now: () => number;
}

interface Waiting {
  readonly change: ChangeEvent;
  readonly size: number;
  readonly until: number;
  readonly settle: (passed: Promise<number>) => void;
}

/**
 * Late transactions that are not kept by name. The first answer after them shows some, nobody can say
 * which, so their tables are told of then; and once more when all of them are over.
 */
interface Overflow {
  readonly tables: Set<string>;
  /** The one numbered last. */
  readonly last: string;
  /** What was heard before the newest of them was late: it says nothing of that one. */
  readonly since: number;
  told: boolean;
}

/** The later of two transaction ids of a stream, which carries 32 bits of each and starts again. */
const later = (a: string, b: string): string => (((Number(a) - Number(b)) | 0) < 0 ? b : a);

export class CommitDoor {
  readonly #deps: CommitDoorDeps;
  /** In the order they came: a change goes through only after every one before it. */
  #waiting: Waiting[] = [];
  /** What those take, and the tables of the changes that found no room beside them. */
  #held = 0;
  readonly #spilled = new Set<string>();
  /** The first of them, once an answer did not show it: nobody behind it goes on before it does. */
  #refused: Waiting | undefined;
  /** Transactions that were not seen in time, and the tables they wrote. */
  readonly #late = new Map<string, Set<string>>();
  /** The late transactions past that many, as one. */
  #more: Overflow | undefined;
  #seen: SeenCommits = Object.assign(() => false, { over: () => false });
  /** The question waited for. One given up may still be out. */
  #question: Promise<void> | undefined;
  /** The questions out, by number, and when each was asked. */
  readonly #out = new Map<number, number>();
  #asked = 0;
  /** The newest question that was answered: `#seen` is its answer, and no older one's after it. */
  #heard = 0;
  #unanswered = false;
  #open = false;
  #urgent = false;
  #wake: (() => void) | undefined;
  #cancelAgain = (): void => undefined;

  constructor(deps: CommitDoorDeps) {
    this.#deps = deps;
  }

  /**
   * This node missed changes. The commit of one may be held still, so that what is read now lacks it, and
   * nothing will tell of it: so all is read again a few times, further and further apart.
   */
  missed(): void {
    if (this.#deps.reader() === undefined) return;
    this.#cancelAgain();
    const again = ([ms, ...more]: readonly number[], since = 0): void => {
      if (ms === undefined) return;
      this.#cancelAgain = this.#deps.schedule(() => {
        this.#deps.late(null);
        again(more, ms);
      }, ms - since);
    };
    again(MISSED_READS_MS);
  }

  /** The frames `change` became, once it went through. */
  arrive(change: ChangeEvent): Promise<number> {
    if (this.#waiting.length === 0) {
      // No transaction: the write is over, and whoever tells of it saw it end (`live-replicator.ts`).
      if (change.txid === '' || this.#deps.reader() === undefined || this.#seen(change.txid)) {
        return this.#deps.pass(change);
      }
    }
    const size = CHANGE_COST + JSON.stringify([change.before, change.after]).length;
    // One alone is kept, whatever it takes: it came over the bus, which has a bound of its own.
    if (this.#waiting.length > 0 && this.#held + size > MAX_HELD) {
      this.#spilled.add(change.table);
      if (change.txid !== '') this.#noteLate(change);
      return Promise.resolve(0);
    }
    return new Promise((settle) => {
      this.#held += size;
      this.#waiting.push({ change, size, until: this.#deps.now() + COMMIT_HOLD_MS, settle });
      if (this.#deps.read(change.table)) {
        this.#urgent = true;
        if (this.#refused === undefined) this.#wake?.();
      }
      if (!this.#open) void this.#untilSeen();
    });
  }

  async #untilSeen(): Promise<void> {
    this.#open = true;
    for (let tries = 0; this.#waiting.length > 0 || this.#late.size > 0 || this.#more; ) {
      const pause = tries > 0 ? policyDelay(ASK_AGAIN, tries) : this.#urgent ? 0 : UNREAD_WAIT_MS;
      const wait = Math.min(pause, this.#left());
      // One that came meanwhile is asked about at once: only those asked before have been refused.
      if (wait > 0 && (await this.#pause(wait))) tries = 0;
      this.#urgent = false;
      const [first] = this.#waiting;
      await this.#ask();
      tries = this.#letThrough() ? 0 : tries + 1;
      this.#refused = first === this.#waiting[0] ? first : undefined;
    }
    this.#open = false;
  }

  /** How much longer the first in line may be held. */
  #left(): number {
    const first = this.#waiting[0];
    return first === undefined ? COMMIT_HOLD_MS : first.until - this.#deps.now();
  }

  /** `true` when a change a window reads came before `ms` were over. */
  #pause(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const ended = (woken: boolean) => (): void => {
        this.#wake = undefined;
        cancel();
        resolve(woken);
      };
      const cancel = this.#deps.schedule(ended(false), ms);
      this.#wake = ended(true);
    });
  }

  /** Until the database answered, or the first in line has waited long enough. */
  async #ask(): Promise<void> {
    const lost = this.#deps.now() - LOST_READ_MS;
    for (const [asked, at] of this.#out) if (at <= lost) this.#out.delete(asked);
    if (this.#question === undefined && this.#out.size < MAX_OUT) this.#question = this.#begin();
    if (this.#question !== undefined) await this.#orAfter(this.#question, this.#left());
  }

  #begin(): Promise<void> {
    this.#asked += 1;
    const asked = this.#asked;
    this.#out.set(asked, this.#deps.now());
    const answer = async (): Promise<void> => {
      try {
        // No database left to ask: nothing to wait for.
        const seen =
          (await this.#deps.reader()?.()) ?? Object.assign(() => true, { over: () => true });
        if (!this.#out.delete(asked)) return;
        if (asked > this.#heard) {
          this.#heard = asked;
          this.#seen = seen;
        }
        if (this.#unanswered) this.#deps.failures.passed();
        this.#unanswered = false;
      } catch (error) {
        if (!this.#out.delete(asked)) return;
        // Asked again until it answers, and said once.
        if (!this.#unanswered) this.#deps.failures.failed(error);
        this.#unanswered = true;
      }
    };
    return this.#orAfter(answer(), ASK_DEADLINE_MS).then(() => {
      this.#question = undefined;
    });
  }

  /** `work`, which never rejects, or `ms`, whichever is over first. */
  #orAfter(work: Promise<void>, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const cancel = this.#deps.schedule(resolve, Math.max(0, ms));
      void work.then(() => {
        cancel();
        resolve();
      });
    });
  }

  /** Whether anything went on. */
  #letThrough(): boolean {
    const now = this.#deps.now();
    const held = this.#waiting.findIndex(
      ({ change, until }) => !this.#seen(change.txid) && change.txid !== '' && now < until,
    );
    const through = held < 0 ? this.#waiting : this.#waiting.slice(0, held);
    this.#waiting = held < 0 ? [] : this.#waiting.slice(held);
    for (const { change, size, settle } of through) {
      this.#held -= size;
      if (change.txid !== '' && !this.#seen(change.txid)) this.#noteLate(change);
      settle(this.#deps.pass(change));
    }
    const tables = new Set<string>();
    if (through.length > 0) {
      for (const table of this.#spilled) tables.add(table);
      this.#spilled.clear();
    }
    for (const [txid, wrote] of this.#late) {
      if (!this.#seen(txid)) continue;
      this.#late.delete(txid);
      for (const table of wrote) tables.add(table);
    }
    for (const table of this.#moreSeen()) tables.add(table);
    if (tables.size > 0) this.#deps.late(tables);
    return through.length > 0 || tables.size > 0;
  }

  /** The tables of the late ones not kept by name, when this answer may or does show them. */
  #moreSeen(): Iterable<string> {
    const more = this.#more;
    if (more === undefined || this.#heard === more.since) return [];
    if (this.#seen.over(more.last)) this.#more = undefined;
    else if (more.told) return [];
    more.told = true;
    return more.tables;
  }

  #noteLate({ txid, table }: ChangeEvent): void {
    const wrote = this.#late.get(txid);
    if (wrote !== undefined) wrote.add(table);
    else if (this.#late.size < MAX_LATE) this.#late.set(txid, new Set([table]));
    else {
      const { tables = new Set<string>(), last = txid } = this.#more ?? {};
      const since = this.#heard;
      this.#more = { tables: tables.add(table), last: later(last, txid), since, told: false };
    }
  }
}
