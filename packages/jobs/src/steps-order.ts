// The order a run's steps were completed in, given back to its body on every replay. A `Promise.race`
// answers with whichever settles first. Once all of it is on the record, the turns each kind of step
// takes decided instead: a job that had shipped an order cancelled it after its next sleep.

import { ambientClock } from '@ultimat3/core';
import { isReservedStepName } from './errors-saga';
import type { StepRecord } from './steps-store';
import { promisesRun, watchedWait } from './watched-wait';

/**
 * How long the end of a body waits for a record on its way. One takes milliseconds, and 300 more when
 * it is written again: past this the store is in trouble, and the attempt's own bounds are the ones that
 * count.
 */
export const LANDS_WITHIN_MS = 500;

interface Entry {
  readonly name: string;
  readonly index: number;
  /** Its `completedAt`: later than that of every entry before it. */
  readonly at: number;
  /** On the record before this attempt began. */
  readonly replayed: boolean;
  /** On the ambient clock's monotonic time: when its record, or its verdict, went on its way. */
  since: number;
  /** Tells the writer that its answer has held others back for a lease (`inTime`). A verdict has none. */
  overdue?: (() => void) | undefined;
  state: 'writing' | 'recorded' | 'given' | 'gone';
}

export interface StepOrder {
  /** What the run has on the record. Once, before anything is stamped. */
  recorded(records: Iterable<StepRecord>): void;
  /**
   * The `completedAt` a step is recorded with: `at`, or a millisecond past the latest one the run has.
   * Two steps end within one millisecond, and the clock of the next worker may be behind this one's.
   * The same answer for the same step, so a write that is tried again keeps its place.
   */
  stamp(name: string, at: number): number;
  /**
   * The `startedAt` of a step that begins now: `at`, or a millisecond past the latest start among the
   * steps that are over. It is what a retry from a step reads to drop all that came after it: begun in the
   * same millisecond, or under the clock of a worker that is behind, a later step kept its old result.
   */
  starts(at: number): number;
  /** A step that began then is over, well or not: what begins from here on came after it. */
  ended(startedAt: number): void;
  /** That record is in the store, or never will be. */
  landed(name: string): void;
  gone(name: string): void;
  /**
   * Nobody can say which: the next replay may answer with it, before all that completed after it. The
   * body hears none of those any more, but `why`, and the attempt that finds the record decides.
   */
  unsure(name: string, why: unknown): void;
  /**
   * What the store answers about the record of `name`, or `undefined` once it has kept a later answer
   * waiting for a lease: the later one never goes first, so it is for the writer to ask again.
   */
  inTime<T>(name: string, asked: Promise<T>): Promise<T | undefined>;
  /**
   * The answer of `name` is on the record and `verdict` still has to pass it: its place is taken now, and
   * the later ones wait for it as for a record on its way.
   */
  judged<T>(name: string, verdict: () => Promise<T>): Promise<T>;
  /** How many answers the body has been given: taken as it asks for a step, handed to `answer`. */
  given(): number;
  /**
   * Until the answer of `name` may go to the body: after each step completed before it. `true` for one
   * this attempt has put on the record, `false` for a replay's.
   */
  answer(name: string, askedAt: number): Promise<boolean>;
  /**
   * For whatever ends a body, a failure or a park: until the body has the answer of every step completed
   * before it, one whose record is on its way included. At once, it would beat an answer the run had, or
   * will find on its record. Those that ask here leave in the order they came, and never reject.
   *
   * A record still on its way is given `LANDS_WITHIN_MS`. A `failure` waits on for an answer that has
   * landed and is only held back by such a one: the next replay gives it, whatever the body hears now.
   * A `park` does not: no body acts on one, and that replay finds the answer.
   */
  settled(end: 'failure' | 'park'): Promise<void>;
}

/**
 * `leaseMs`: that of the claim. A record on its way for longer is asked after (`inTime`), and a verdict
 * that takes longer holds nothing back any more.
 *
 * `over`: the claim takes no write of this attempt any more. Until then one on its way may land, and no
 * answer passes it: a drain aborts `signal` well before that. Past it a body starts and records nothing
 * on what it hears.
 */
export function stepOrder(
  signal: AbortSignal,
  leaseMs?: number,
  over: () => boolean = () => signal.aborted,
): StepOrder {
  /** Never none: asked after again and again with no time in between, no store would get to answer. */
  const patienceMs = leaseMs === undefined ? undefined : Math.max(leaseMs, LANDS_WITHIN_MS);
  const entries: Entry[] = [];
  const byName = new Map<string, Entry>();
  const waiting = new Map<Entry, () => void>();
  const wait = watchedWait();
  /** `settled`'s own: a wait is one caller's at a time. */
  const quiet = watchedWait();
  let ending: Promise<void> = Promise.resolve();
  /** Every entry before it has been given, or passed over. */
  let head = 0;
  /** Passed over: a later one was given, and nobody had asked for these. A step inside a step never is. */
  const passed = new Set<Entry>();
  let given = 0;
  let pumping = false;
  /** The latest start among the steps that are over. */
  let latestStart = Number.NEGATIVE_INFINITY;
  const ended = (startedAt: number): void => {
    latestStart = Math.max(latestStart, startedAt);
  };
  /** The first record nobody can say is in the store. */
  let doubt: { readonly index: number; readonly why: unknown } | undefined;

  const add = (name: string, at: number, replayed: boolean): Entry => {
    const state = replayed ? 'recorded' : 'writing';
    const since = ambientClock().monotonic();
    const entry: Entry = { name, index: entries.length, at, replayed, since, state };
    entries.push(entry);
    byName.set(name, entry);
    return entry;
  };

  const give = (entry: Entry): void => {
    for (const earlier of entries.slice(head, entry.index)) {
      if (earlier.state === 'recorded') passed.add(earlier);
    }
    entry.state = 'given';
    head = entry.index + 1;
    given += 1;
    quiet.changed();
  };

  const first = (): Entry | undefined => {
    for (let at = head; ; at += 1) {
      const entry = entries[at];
      if (entry === undefined || entry.state === 'writing' || entry.state === 'recorded')
        return entry;
      head = at + 1;
    }
  };

  /** The earliest that is asked for, or on its way to the store with a later one behind it. */
  const next = (): Entry | undefined => {
    for (let at = head; at < entries.length; at += 1) {
      const entry = entries[at];
      if (entry !== undefined && (waiting.has(entry) || entry.state === 'writing')) return entry;
    }
    return undefined;
  };

  /**
   * One answer at a time, the earliest first: once every promise chained on it has run, the body has
   * acted on it, and what it asks for next takes its own place in the order. Never a turn of the loop:
   * the answers a run has are given before anything that comes from outside, a refusal or a timeout.
   */
  const pump = async (): Promise<void> => {
    while (waiting.size > 0) {
      await promisesRun();
      const entry = next();
      if (entry?.state === 'writing') {
        // One lease, and the store is asked again: with no `timeout` on the job nothing else ends this. The
        // later ones never go first, since the write may land yet and the next replay answers with it.
        // One before it that is asked for meanwhile is on the record, and does not wait for this write.
        const left =
          patienceMs === undefined
            ? undefined
            : entry.since + patienceMs - ambientClock().monotonic();
        signal.addEventListener('abort', wait.changed);
        const inTime = await wait.until(
          () => entry.state !== 'writing' || next() !== entry || over(),
          left,
        );
        signal.removeEventListener('abort', wait.changed);
        if (entry.state !== 'writing' || (inTime && !over())) continue;
        entry.since = ambientClock().monotonic();
        if (over() || entry.overdue === undefined) entry.state = 'recorded';
        else entry.overdue();
        continue;
      }
      const answer = entry === undefined ? undefined : waiting.get(entry);
      if (entry === undefined || answer === undefined) continue;
      waiting.delete(entry);
      give(entry);
      answer();
    }
    pumping = false;
  };

  const everyoneBefore = async (kind: 'failure' | 'park', endsAt: number): Promise<void> => {
    // One that ends in this very moment first: a sleep whose time had come before the attempt began.
    await promisesRun();
    const end = entries.length;
    const owed = (): boolean => {
      const entry = next();
      if (entry === undefined || entry.index >= end) return false;
      return entry.state !== 'writing' || !over();
    };
    const landed = (): boolean =>
      kind === 'failure' && !over() && [...waiting.keys()].some((step) => step.index < end);
    for (let before = -1; before !== given || owed(); ) {
      before = given;
      if (owed()) {
        signal.addEventListener('abort', quiet.changed);
        const inTime = await quiet.until(() => !owed(), endsAt - ambientClock().monotonic());
        if (!inTime) await quiet.until(() => !landed());
        signal.removeEventListener('abort', quiet.changed);
        if (!inTime && owed()) return promisesRun();
      }
      // What the body does with the last of them, and what that asks for.
      await promisesRun();
    }
  };

  const settle = (name: string, state: 'recorded' | 'gone'): void => {
    const entry = byName.get(name);
    if (entry?.state !== 'writing') return;
    entry.state = state;
    entry.overdue = undefined;
    wait.changed();
    quiet.changed();
  };

  /** Until its turn has come. */
  const turn = async (entry: Entry, askedAt: number): Promise<void> => {
    if (entry.state === 'given' || entry.state === 'gone') return;
    // Asked for after all: a body that does work of its own between two steps.
    if (passed.delete(entry)) head = Math.min(head, entry.index);
    // Nothing was given since the body asked for this one, and nothing before it is left to ask for.
    else if (passed.size === 0 && given === askedAt && first() === entry) return give(entry);
    await new Promise<void>((answered) => {
      waiting.set(entry, answered);
      wait.changed();
      if (pumping) return;
      pumping = true;
      void pump();
    });
  };

  return {
    recorded(records) {
      const all = [...records];
      for (const { status, startedAt } of all) {
        if (status === 'completed' || status === 'failed') ended(startedAt);
      }
      const completed = all.filter(
        (step) => step.status === 'completed' && !isReservedStepName(step.name),
      );
      const at = (step: StepRecord): number => step.completedAt ?? 0;
      // Rows of a release before this one may share an instant: any order will do that is the same one
      // on every replay.
      completed.sort(
        (a, b) => at(a) - at(b) || a.startedAt - b.startedAt || (a.name < b.name ? -1 : 1),
      );
      for (const step of completed) add(step.name, at(step), true);
    },
    stamp(name, at) {
      const known = byName.get(name);
      if (known !== undefined) return known.at;
      const latest = entries.at(-1);
      return add(name, latest === undefined ? at : Math.max(at, latest.at + 1), false).at;
    },
    starts: (at) => Math.max(at, latestStart + 1),
    ended,
    landed: (name) => settle(name, 'recorded'),
    gone: (name) => settle(name, 'gone'),
    unsure(name, why) {
      const entry = byName.get(name);
      if (entry?.state !== 'writing') return;
      if (doubt === undefined || entry.index < doubt.index) doubt = { index: entry.index, why };
      for (const [later, answered] of waiting) {
        if (later.index < entry.index) continue;
        waiting.delete(later);
        answered();
      }
      settle(name, 'gone');
    },
    inTime(name, asked) {
      const entry = byName.get(name);
      if (entry?.state !== 'writing') return asked;
      entry.since = ambientClock().monotonic();
      const late = new Promise<undefined>((give) => {
        entry.overdue = () => give(undefined);
      });
      return Promise.race([asked, late]);
    },
    async judged(name, verdict) {
      const entry = byName.get(name);
      if (entry?.state === 'recorded') {
        if (passed.delete(entry)) head = Math.min(head, entry.index);
        entry.since = ambientClock().monotonic();
        entry.state = 'writing';
      }
      try {
        const answer = await verdict();
        settle(name, 'recorded');
        return answer;
      } catch (error) {
        settle(name, 'gone');
        throw error;
      }
    },
    given: () => given,
    async answer(name, askedAt) {
      const entry = byName.get(name);
      if (entry === undefined) return false;
      const doubted = (): boolean => doubt !== undefined && entry.index > doubt.index;
      if (!doubted()) await turn(entry, askedAt);
      if (doubted()) throw doubt?.why;
      return !entry.replayed;
    },
    settled(end) {
      const endsAt = ambientClock().monotonic() + LANDS_WITHIN_MS;
      ending = ending.then(() => everyoneBefore(end, endsAt));
      return ending;
    },
  };
}
