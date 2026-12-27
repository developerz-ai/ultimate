// The steps an attempt has started and nothing has settled yet. A `Promise.all` is over at its first
// rejection — a `sleep`, a failure — with the steps beside it still running: handed back at that
// instant, the row's next attempt ran each of them again, because its record was refused.

import { ambientClock } from '@ultimat3/core';
import { JobAbortedError } from './errors';
import { asStep, bodyReturned } from './step-scope';
import type { StepOrder } from './steps-order';
import { LANDS_WITHIN_MS } from './steps-order';
import type { StepSuspension } from './steps-suspension';
import { isStepSuspension } from './steps-suspension';
import { loopTurn, watchedWait, within } from './watched-wait';

/** A step that failed once the body was over: no code of the body's hears of it. */
export interface UnheardFailure {
  readonly step: string;
  readonly error: unknown;
}

/** What `leave` found when it closed the attempt. */
export interface LeftBehind {
  /** The steps still running once the limit had passed. Empty when it was not the limit. */
  readonly running: readonly string[];
  /** The run is due then: the earliest instant a step parked for, or now, one having been cut. */
  readonly resumeAt: number | undefined;
  /** The latest one. */
  readonly unheard: UnheardFailure | undefined;
  /**
   * The row is parked. An event published while it was being parked found it running and woke nobody:
   * asked for once more, and the run made due if it is there.
   */
  readonly parked: () => Promise<void>;
}

/** How long an attempt whose body is over may wait. */
export interface LeaveBounds {
  /** For the steps still running, an instant of the ambient clock's monotonic time. */
  readonly endsAt: number;
  /**
   * The body FAILED, and its verdict must reach the row: once the attempt is cancelled every wait ends
   * at this instant at the latest. Absent for a run that parked, which waits until its row is taken.
   */
  readonly cutAt?: () => number;
  /** For the record of a step that was never called, whatever ended the attempt. */
  readonly recordMs: number;
  /** Told of a step the body comes to once this is over with nothing cut: no attempt starts that one. */
  readonly late?: (step: string) => void;
}

export interface InFlightOptions {
  /** The attempt's cancellation. */
  readonly signal: AbortSignal;
  readonly order: StepOrder;
  /** Whether a step that ended now could still be recorded: past it there is nothing to wait for. */
  readonly recordable: () => boolean;
  /** Nothing of the body's starts past this call. No turn of the loop before it. */
  readonly stop: () => void;
  /** Nor is anything recorded. */
  readonly close: () => void;
  readonly now: () => number;
}

export interface TrackHow {
  /** Cut, it runs on the next attempt, which a `once` step does not. */
  readonly again?: boolean;
  /** A sleep or a wait: the run is woken for its answer. */
  readonly wakes?: boolean;
}

export interface StepsInFlight {
  /** A step of the body's, by the name it is recorded under. Answered in the order of the record. */
  track<T>(step: string, work: () => Promise<T>, how?: TrackHow): Promise<T>;
  /**
   * `work` records that a step begins, or takes that back: `leave` never closes in between. Given what
   * resolves once `leave` waits for no answer to the first any more: it is the second it needs then.
   */
  recording<T>(work: (enough: Promise<void>) => Promise<T>): Promise<T>;
  /**
   * The wait of a step still at work is on the record: the run wakes for it, whatever becomes of the
   * step. Answers the way out, for a step that ends otherwise after all.
   */
  parking(park: StepSuspension): () => void;
  /** The body is over: wait for what it left running, then close. */
  leave(bounds: LeaveBounds): Promise<LeftBehind>;
  /** How long a step's failure was kept from the body, for the answers that came before it. */
  heldMs(error: unknown): number;
}

/** Asked all at once, so that one that does not answer, or fails, hides no other. */
const anyYes = (asked: readonly Promise<boolean>[]): Promise<boolean> =>
  new Promise((answer, refuse) => {
    for (const one of asked) {
      one.then(
        (yes) => {
          if (yes) answer(true);
        },
        () => undefined,
      );
    }
    void Promise.allSettled(asked).then((all) => {
      const failed = all.find((one) => one.status === 'rejected');
      if (failed === undefined) answer(false);
      else refuse(failed.reason);
    });
  });

export function stepsInFlight(options: InFlightOptions): StepsInFlight {
  const { signal, order, now } = options;
  const running = new Map<symbol, { readonly step: string; readonly again: boolean }>();
  const parked = new Set<StepSuspension>();
  const recordings = new Set<Promise<unknown>>();
  const wait = watchedWait();
  let unheard: UnheardFailure | undefined;
  /** A step was told to stop, or not started, because the attempt was ending. */
  let interrupted = false;
  /** The body was told of a park, and may be over by it. */
  let toldOfPark = false;
  /** What the run was woken for came after that: asleep again, its body would hear of it at the next wake. */
  let unheardWake = false;
  let late: LeaveBounds['late'];
  const enough = Promise.withResolvers<void>();
  const held = new Map<unknown, number>();

  return {
    track: (step, work, { again = true, wakes = false } = {}) =>
      asStep(async () => {
        const id = Symbol(step);
        running.set(id, { step, again });
        const askedAt = order.given();
        const tooLate = late;
        try {
          const answer = await work();
          const isNew = await order.answer(step, askedAt);
          // Not a replay's: a run would be due again for it at every attempt, for as long as it sleeps.
          unheardWake ||= wakes && isNew && toldOfPark;
          return answer;
        } catch (error) {
          if (error instanceof JobAbortedError) tooLate?.(step);
          // Either may end the body: what is on the record goes first, or a race that had its answer
          // would wait out the sleep that lost it, and one whose loser fails again would fail.
          const park = isStepSuspension(error);
          if (park) parked.add(error);
          const failedAt = ambientClock().monotonic();
          await order.settled(park ? 'park' : 'failure');
          const ms = ambientClock().monotonic() - failedAt;
          // Hardly ever: an attempt that catches many failures keeps none of them for this.
          if (ms >= 1) held.set(error, ms);
          toldOfPark ||= park;
          if (!park && signal.aborted) {
            interrupted = true;
          } else if (!park && bodyReturned() && options.recordable()) {
            unheard = { step, error };
          }
          throw error;
        } finally {
          running.delete(id);
          wait.changed();
        }
      }),

    parking(park) {
      parked.add(park);
      return () => void parked.delete(park);
    },

    async recording(work) {
      const record = work(enough.promise);
      recordings.add(record);
      try {
        return await record;
      } finally {
        recordings.delete(record);
        wait.changed();
      }
    },

    async leave({ endsAt, cutAt, recordMs, late: tell }) {
      const clock = ambientClock();
      const lost = (): boolean => !options.recordable();
      const over = (): boolean => running.size === 0 || lost();
      let waited = false;

      /** `false` when `limit` came first, or the cut, which a cancel in the middle of this brings. */
      const until = async (done: () => boolean, limit: number): Promise<boolean> => {
        for (;;) {
          const cut = cutAt !== undefined && signal.aborted;
          const ends = cut ? Math.min(limit, cutAt()) : limit;
          const heard = (): boolean => done() || (cutAt !== undefined && !cut && signal.aborted);
          const inTime = await wait.until(heard, ends - clock.monotonic());
          if (!inTime || done()) return inTime;
        }
      };

      const quiet = async (): Promise<boolean> => {
        for (;;) {
          waited ||= !over();
          if (!(await until(over, endsAt))) return false;
          if (lost()) return true;
          // A branch handed one step's answer starts its next within the turn: that one is waited
          // for too, or it would run with nobody left to record it.
          await loopTurn();
          if (over()) return true;
        }
      };

      let inTime: boolean;
      signal.addEventListener('abort', wait.changed);
      try {
        inTime = await quiet();
        if (inTime && !lost()) late = tell;
        options.stop();
        // The row is this attempt's until it closes: a step that ends meanwhile is recorded still. And one
        // that began and was not called is taken back, though the store has not said that it has it.
        const settled = (): boolean => recordings.size === 0;
        const closesAt = clock.monotonic() + recordMs;
        if (!(await until(settled, Math.min(closesAt, clock.monotonic() + LANDS_WITHIN_MS)))) {
          enough.resolve();
          await until(settled, closesAt);
        }
        options.close();
      } finally {
        signal.removeEventListener('abort', wait.changed);
      }
      const wakes = [...parked].map((step) => step.resumeAt);
      const onRecord = new Set([...parked].map((step) => step.step));
      const cut = inTime ? [] : [...running.values()].filter((one) => !onRecord.has(one.step));
      // Nothing of that step failed: under a sleep of 30 days a deploy, or the bound, put it off for as
      // long. The bound once for each sleep: a step it cuts every time would run at every lease.
      const retries = cut.some((one) => one.again) && [...parked].some((one) => one.begun);
      if (interrupted || retries || unheardWake) wakes.push(now());
      // A publish wakes the runs it finds parked, and this one was still running: what arrived
      // meanwhile is asked for once more, or it would wait for the backstop poll.
      if (waited && cutAt === undefined) {
        const came = anyYes([...parked].map(async ({ arrived }) => (await arrived?.()) === true));
        if (await within(came, endsAt - clock.monotonic())) wakes.push(now());
      }
      return {
        running: cut.map((one) => one.step),
        // No spread: a call takes only so many arguments, and a run may sleep in any number of branches.
        resumeAt: wakes.reduce<number | undefined>((a, b) => Math.min(a ?? b, b), undefined),
        unheard,
        parked: async () => {
          await anyYes(
            [...parked].map(async ({ arrived, wake }) => {
              if (wake === undefined || (await arrived?.()) !== true) return false;
              await wake();
              return true;
            }),
          );
        },
      };
    },

    heldMs: (error) => held.get(error) ?? 0,
  };
}
