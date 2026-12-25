// The simulator's time: one number that moves only when the schedule says so, the timers waiting on
// it, and the process globals a job arms (`setTimeout`, `Math.random`) turned to both for the length
// of a run. A store's own client keeps the real timers: `passthrough` is up while a call is out.

import type { Clock } from '@ultimat3/core';
import type { IntervalScheduler } from './renewal-timer';
import type { SimRandom } from './sim-random-fixture';

/** Where every run starts: a fixed instant, so two runs of a seed read the same numbers. */
export const SIM_EPOCH_MS = Date.UTC(2026, 11, 23);

export interface SimTimer {
  readonly owner: unknown;
  at: number;
  readonly every?: number;
  readonly fire: () => void;
}

export interface SimTime {
  readonly clock: Clock;
  now(): number;
  /** Never backwards: moving to a time already past leaves the clock where it is. */
  moveTo(at: number): void;
  /** Arm a timer for whoever `owner()` says is running. Answers its cancel. */
  after(ms: number, fire: () => void, every?: number): () => void;
  readonly renewals: IntervalScheduler;
  /** Every timer armed, oldest first. */
  timers(): readonly SimTimer[];
  drop(timer: SimTimer): void;
  /** Event-loop turns until every promise that can settle without the schedule has. */
  turn(): Promise<void>;
  /** Run `work` — a call to a real store — with the process's own timers under it. */
  real<T>(work: () => Promise<T>): Promise<T>;
  /** Run `work` — others moving while a call waits between two statements — on simulated ones. */
  simulated<T>(work: () => Promise<T>): Promise<T>;
  /** Put the globals back. */
  release(): void;
}

export function simTime(owner: () => unknown, random: SimRandom): SimTime {
  let now = SIM_EPOCH_MS;
  let passthrough = false;
  const armed = new Set<SimTimer>();
  const { setTimeout, clearTimeout, setImmediate } = globalThis;
  const unit = Math.random;

  const after = (ms: number, fire: () => void, every?: number): (() => void) => {
    const timer: SimTimer = {
      owner: owner(),
      at: now + Math.max(0, ms),
      fire,
      ...(every === undefined ? {} : { every }),
    };
    armed.add(timer);
    return () => armed.delete(timer);
  };

  /** Not the simulation's: a store's own client, or what an earlier test file of this process left. */
  const foreign = (): boolean => !passthrough && owner() === undefined;
  const handles = new WeakMap<object, () => void>();
  const simulated = (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): unknown => {
    if (passthrough || foreign()) return setTimeout(run, ms, ...args);
    const handle = { unref: () => handle, ref: () => handle, hasRef: () => false };
    handles.set(
      handle,
      after(ms, () => run(...args)),
    );
    return handle;
  };
  const cancelled = (handle: unknown): void => {
    const cancel = typeof handle === 'object' && handle !== null ? handles.get(handle) : undefined;
    if (cancel === undefined) clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
    else cancel();
  };
  /** Turns a job itself waits for (`steps.ts`): no time passes in one, so `turn` sees them all through. */
  let turning = 0;
  const immediate = (run: (...args: unknown[]) => void, ...args: unknown[]): unknown => {
    if (passthrough || foreign()) return setImmediate(run, ...args);
    turning += 1;
    return setImmediate(() => {
      turning -= 1;
      run(...args);
    });
  };
  Object.assign(globalThis, {
    setTimeout: simulated,
    clearTimeout: cancelled,
    setImmediate: immediate,
  });
  Math.random = () => (foreign() ? unit() : random.unit());

  const under = async <T>(real: boolean, work: () => Promise<T>): Promise<T> => {
    const before = passthrough;
    passthrough = real;
    try {
      return await work();
    } finally {
      passthrough = before;
    }
  };

  return {
    clock: { now: () => new Date(now), monotonic: () => now - SIM_EPOCH_MS },
    now: () => now,
    moveTo: (at) => {
      now = Math.max(now, at);
    },
    after,
    renewals: (tick, intervalMs) => after(intervalMs, tick, intervalMs),
    timers: () => [...armed],
    drop: (timer) => {
      armed.delete(timer);
    },
    turn: async () => {
      do await new Promise<void>((done) => setImmediate(done));
      while (turning > 0);
    },
    real: (work) => under(true, work),
    simulated: (work) => under(false, work),
    release: () => {
      Object.assign(globalThis, { setTimeout, clearTimeout, setImmediate });
      Math.random = unit;
    },
  };
}
