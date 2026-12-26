// The steps an attempt has started and nothing has settled yet. A `Promise.all` is over at its first
// rejection — a `sleep`, a failure — with the steps beside it still running: handed back at that
// instant, the row's next attempt ran each of them again, because its record was refused.

import { ambientClock } from '@ultimat3/core';
import { asStep, bodyReturned } from './step-scope';
import type { StepOrder } from './steps-order';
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
  /** For the steps still running, counted from here. */
  readonly limitMs: number;
  /**
   * The body FAILED, and its verdict must reach the row: once the attempt is cancelled the steps get
   * this much longer. Absent for a run that parked, which waits until its row is taken from it.
   */
  readonly cutMs?: () => number;
  /** For the record of a step that was never called, whatever ended the attempt. */
  readonly recordMs: number;
}

export interface InFlightOptions {
  /** The attempt's cancellation. */
  readonly signal: AbortSignal;
  readonly order: StepOrder;
  /** Whether a step that ended now could still be recorded: past it there is nothing to wait for. */
  readonly recordable: () => boolean;
  /** Nothing of the body's starts or is recorded past this call. No turn of the loop before it. */
  readonly close: () => void;
  readonly now: () => number;
}

export interface StepsInFlight {
  /** A step of the body's, by the name it is recorded under. Answered in the order of the record. */
  track<T>(step: string, work: () => Promise<T>): Promise<T>;
  /** `work` records that a step begins, or takes that back: `leave` never closes in between. */
  recording<T>(work: () => Promise<T>): Promise<T>;
  /** The body is over: wait for what it left running, then close. */
  leave(bounds: LeaveBounds): Promise<LeftBehind>;
}

export function stepsInFlight(options: InFlightOptions): StepsInFlight {
  const { signal, order, now } = options;
  const running = new Map<symbol, string>();
  const parked = new Set<StepSuspension>();
  const recordings = new Set<Promise<unknown>>();
  const wait = watchedWait();
  let unheard: UnheardFailure | undefined;
  /** A step was told to stop, or not started, because the attempt was ending. */
  let interrupted = false;

  return {
    track: (step, work) =>
      asStep(async () => {
        const id = Symbol(step);
        running.set(id, step);
        const askedAt = order.given();
        try {
          const answer = await work();
          await order.answer(step, askedAt);
          return answer;
        } catch (error) {
          // Either may end the body: what is on the record goes first, or a race that had its answer
          // would wait out the sleep that lost it, and one whose loser fails again would fail.
          const park = isStepSuspension(error);
          await order.settled(park ? 'park' : 'failure');
          if (park) {
            parked.add(error);
          } else if (signal.aborted) {
            interrupted = true;
          } else if (bodyReturned() && options.recordable()) {
            unheard = { step, error };
          }
          throw error;
        } finally {
          running.delete(id);
          wait.changed();
        }
      }),

    async recording(work) {
      const record = work();
      recordings.add(record);
      try {
        return await record;
      } finally {
        recordings.delete(record);
      }
    },

    async leave({ limitMs, cutMs, recordMs }) {
      const clock = ambientClock();
      const left = (until: number): number => until - clock.monotonic();
      const endsAt = clock.monotonic() + limitMs;
      const lost = (): boolean => !options.recordable();
      const cut = (): boolean => cutMs !== undefined && signal.aborted;
      let waited = false;

      /** Until no step runs, or `stop()`: `false` when `limit` came first. */
      const quiet = async (stop: () => boolean, limit: number): Promise<boolean> => {
        const done = (): boolean => running.size === 0 || stop();
        for (;;) {
          waited ||= !done();
          if (!(await wait.until(done, left(limit)))) return false;
          if (stop()) return true;
          // A branch handed one step's answer starts its next within the turn: that one is waited
          // for too, or it would run with nobody left to record it.
          await loopTurn();
          if (done()) return true;
        }
      };

      let inTime: boolean;
      signal.addEventListener('abort', wait.changed);
      try {
        inTime = await quiet(() => lost() || cut(), endsAt);
        if (inTime && running.size > 0 && !lost()) {
          inTime = await quiet(lost, Math.min(endsAt, clock.monotonic() + (cutMs?.() ?? 0)));
        }
      } finally {
        signal.removeEventListener('abort', wait.changed);
        options.close();
      }
      if (recordings.size > 0) await within(Promise.allSettled([...recordings]), recordMs);
      const wakes = [...parked].map((step) => step.resumeAt);
      // Nothing of that step failed: under a sleep of 30 days a deploy put it off for as long.
      if (interrupted) wakes.push(now());
      // A publish wakes the runs it finds parked, and this one was still running: what arrived
      // meanwhile is asked for once more, or it would wait for the backstop poll.
      if (waited && cutMs === undefined) {
        for (const { arrived } of parked) {
          const came = arrived?.();
          if (came !== undefined && (await within(came, left(endsAt)))) wakes.push(now());
        }
      }
      return {
        running: inTime ? [] : [...running.values()],
        resumeAt: wakes.length === 0 ? undefined : Math.min(...wakes),
        unheard,
        parked: async () => {
          for (const { arrived, wake } of parked) {
            if (wake !== undefined && (await arrived?.()) === true) return wake();
          }
        },
      };
    },
  };
}
