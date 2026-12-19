// Single responsibility: the event loop's recent lag as one number a NATS drop is read against —
// the p99 of the last 10 s of `process.event_loop_lag` readings off core's instrumentation bus, or
// how late the next reading already is if that is larger. A window holds one subscription, from
// its open to its close.

import { type Clock, subscribe, systemClock } from '@ultimat3/core';

/** How far back a drop looks: ten of core's one-a-second samples. */
export const LOOP_LAG_WINDOW_MS = 10_000;

export interface LoopLagWindow {
  /** p99 (nearest rank) of the window's readings, or the stall in progress, in ms; 0 with none. */
  readonly lagMs: () => number;
  /** Unsubscribes; a second call is a no-op. */
  readonly close: () => void;
}

interface Reading {
  readonly at: number;
  readonly lagMs: number;
}

/**
 * Opens a window on the bus. The pending lateness is computed HERE, from the time since the last
 * reading: a stall still in progress runs no code in core, so no event can carry it, and a drop's
 * socket callback can run before the sampler's overdue timer. A sampler that stopped said so
 * (`nextInMs: null`), so its silence is never read as a stall; with no sampler at all this is 0.
 */
export function loopLagWindow(clock: Pick<Clock, 'monotonic'> = systemClock): LoopLagWindow {
  let readings: Reading[] = [];
  // When the reading after the last one is due, on `clock`; undefined while none is.
  let dueAt: number | undefined;
  const prune = (now: number): void => {
    readings = readings.filter((reading) => reading.at > now - LOOP_LAG_WINDOW_MS);
  };
  const release = subscribe('process.event_loop_lag', ({ payload }) => {
    const now = clock.monotonic();
    readings.push({ at: now, lagMs: payload.lagMs });
    prune(now);
    dueAt = payload.nextInMs === null ? undefined : now + payload.nextInMs;
  });
  return {
    lagMs: () => {
      const now = clock.monotonic();
      prune(now);
      const sorted = readings.map((reading) => reading.lagMs).sort((a, b) => a - b);
      const p99 = sorted[Math.ceil(sorted.length * 0.99) - 1] ?? 0;
      return Math.max(p99, dueAt === undefined ? 0 : now - dueAt);
    },
    close: release,
  };
}
