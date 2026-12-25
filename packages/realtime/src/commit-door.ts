// A change is told as its commit is written, and a read sees the commit a moment later: when the
// backend has left its transaction, which behind a synchronous standby is after the standby answered.
// A live window is READ on a change, so the change waits here until a read would hold it, and what a
// read may claim (`LiveQueryRegistry.lastLsn`) is only ever what went through.

import type { SeenCommits } from '@ultimat3/query';
import type { ChangeEvent } from './changefeed';
import type { DependencyFailures } from './failure-report';
import { policyDelay, type ReconnectBackoff, type Scheduler } from './thundering-herd';

/** Between two questions while a commit is not seen yet. */
const ASK_AGAIN: ReconnectBackoff = { base: 2, max: 500, factor: 2, jitter: 'none' };

/**
 * The longest a change holds back those behind it. Past it the change goes on, and the windows over
 * its table are read once more when its commit is seen after all.
 */
export const COMMIT_HOLD_MS = 1_000;

/** A question unanswered for this long is asked anew: its connection may be gone. */
const ASK_DEADLINE_MS = 5_000;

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
  /** Commits on these tables are seen now, and their changes went on before they were. */
  readonly late: (tables: ReadonlySet<string>) => void;
  readonly failures: DependencyFailures;
  readonly schedule: Scheduler;
  /** Milliseconds that only grow. */
  readonly now: () => number;
}

interface Waiting {
  readonly change: ChangeEvent;
  readonly until: number;
  readonly settle: (passed: Promise<number>) => void;
}

export class CommitDoor {
  readonly #deps: CommitDoorDeps;
  /** In the order they came: a change goes through only after every one before it. */
  #waiting: Waiting[] = [];
  /** Transactions that were not seen in time, and the tables they wrote. */
  readonly #late = new Map<string, Set<string>>();
  #seen: SeenCommits = () => false;
  #question: Promise<void> | undefined;
  #unanswered = false;
  #open = false;
  #urgent = false;
  #wake: (() => void) | undefined;

  constructor(deps: CommitDoorDeps) {
    this.#deps = deps;
  }

  /** The frames `change` became, once it went through. */
  arrive(change: ChangeEvent): Promise<number> {
    if (this.#waiting.length === 0) {
      // No transaction: the write is over, and whoever tells of it saw it end (`live-replicator.ts`).
      if (change.txid === '' || this.#deps.reader() === undefined || this.#seen(change.txid)) {
        return this.#deps.pass(change);
      }
    }
    return new Promise((settle) => {
      this.#waiting.push({ change, until: this.#deps.now() + COMMIT_HOLD_MS, settle });
      if (this.#deps.read(change.table)) {
        this.#urgent = true;
        this.#wake?.();
      }
      if (!this.#open) void this.#untilSeen();
    });
  }

  async #untilSeen(): Promise<void> {
    this.#open = true;
    for (let tries = 0; this.#waiting.length > 0 || this.#late.size > 0; ) {
      const pause = tries > 0 ? policyDelay(ASK_AGAIN, tries) : this.#urgent ? 0 : UNREAD_WAIT_MS;
      const wait = Math.min(pause, this.#left());
      // One that came meanwhile is asked about at once: only those asked before have been refused.
      if (wait > 0 && (await this.#pause(wait))) tries = 0;
      this.#urgent = false;
      await this.#ask();
      tries = this.#letThrough() ? 0 : tries + 1;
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

  /** Until the database answered, or the first in line has waited long enough. One question at once. */
  async #ask(): Promise<void> {
    const asked = this.#question ?? this.#begin();
    this.#question = asked;
    await this.#orAfter(asked, this.#left());
  }

  #begin(): Promise<void> {
    const answer = async (): Promise<void> => {
      try {
        this.#seen = (await this.#deps.reader()?.()) ?? (() => true);
        if (this.#unanswered) this.#deps.failures.passed();
        this.#unanswered = false;
      } catch (error) {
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
    for (const { change, settle } of through) {
      if (change.txid !== '' && !this.#seen(change.txid)) this.#noteLate(change);
      settle(this.#deps.pass(change));
    }
    const tables = new Set<string>();
    for (const [txid, wrote] of this.#late) {
      if (!this.#seen(txid)) continue;
      this.#late.delete(txid);
      for (const table of wrote) tables.add(table);
    }
    if (tables.size > 0) this.#deps.late(tables);
    return through.length > 0 || tables.size > 0;
  }

  #noteLate({ txid, table }: ChangeEvent): void {
    // Full, the database answers nobody: what it held back is over by the time it does.
    const known = this.#late.has(txid) || this.#late.size < MAX_LATE;
    const under = known ? txid : ([...this.#late.keys()].at(-1) ?? txid);
    this.#late.set(under, (this.#late.get(under) ?? new Set()).add(table));
  }
}
