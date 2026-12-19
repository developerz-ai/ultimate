// Tests for the event-loop lag a NATS drop is read against: the p99 of the last 10 s of
// `process.event_loop_lag` readings off the real bus, or a stall still in progress if larger, and
// a subscription that lives exactly as long as the window.

import { afterEach, describe, expect, test } from 'bun:test';
import { frozenClock, instrument, subscriberCount } from '@ultimat3/core';
import { LOOP_LAG_WINDOW_MS, type LoopLagWindow, loopLagWindow } from './loop-lag-window';

let open: LoopLagWindow | undefined;
afterEach(() => {
  open?.close();
  open = undefined;
});

const reading = (lagMs: number, nextInMs: number | null = 1_000): void =>
  instrument('process.event_loop_lag', { lagMs, nextInMs });

describe('loopLagWindow', () => {
  test('0 with no reading: no sampler is no lag', () => {
    const clock = frozenClock(1_700_000_000_000);
    open = loopLagWindow(clock);
    clock.advance(60_000);
    expect(open.lagMs()).toBe(0);
  });

  test('the p99 of the last 10 s of readings, and a stall ages out of it', () => {
    const clock = frozenClock(1_700_000_000_000);
    open = loopLagWindow(clock);
    reading(300);
    expect(open.lagMs()).toBe(300);
    // Nine on-time readings a second apart: the stall is still inside the 10 s window.
    for (let sample = 0; sample < 9; sample += 1) {
      clock.advance(1_000);
      reading(0);
    }
    expect(open.lagMs()).toBe(300);
    // The tenth second puts it exactly 10 s back: out.
    clock.advance(1_000);
    reading(0);
    expect(open.lagMs()).toBe(0);
    clock.advance(1_000);
    reading(900);
    expect(open.lagMs()).toBe(900);
    expect(LOOP_LAG_WINDOW_MS).toBe(10_000);
  });

  test('nearest-rank p99: a stall in the worst 1 % is ignored, one rank above it is not', () => {
    const clock = frozenClock(1_700_000_000_000);
    open = loopLagWindow(clock);
    reading(5_000);
    reading(4_000);
    for (let sample = 0; sample < 198; sample += 1) reading(1);
    expect(open.lagMs()).toBe(1);
    // A third stall reaches rank 198 of 200: the p99 is a stall now.
    reading(3_000);
    expect(open.lagMs()).toBe(3_000);
  });

  // A drop's socket callback can run before the sampler's overdue timer after a stall: the read
  // that explains the drop must already see the stall it is in, not only the readings behind it.
  test('a stall still in progress counts, before its reading lands', () => {
    const clock = frozenClock(1_700_000_000_000);
    open = loopLagWindow(clock);
    reading(0, 1_000);
    clock.advance(8_000);
    expect(open.lagMs()).toBe(7_000);
    reading(7_000, 1_000);
    expect(open.lagMs()).toBe(7_000);
  });

  test('a stopped sampler is no stall: its silence after the last reading reads as nothing', () => {
    const clock = frozenClock(1_700_000_000_000);
    open = loopLagWindow(clock);
    reading(0, 1_000);
    clock.advance(500);
    reading(0, null);
    clock.advance(8_000);
    expect(open.lagMs()).toBe(0);
  });

  test('subscribes on open and unsubscribes on close, once however often closed', () => {
    const clock = frozenClock(1_700_000_000_000);
    const before = subscriberCount();
    const window = loopLagWindow(clock);
    expect(subscriberCount()).toBe(before + 1);
    window.close();
    window.close();
    expect(subscriberCount()).toBe(before);
    // Closed: a reading reaches nothing, and the window reads as it did.
    reading(5_000);
    expect(window.lagMs()).toBe(0);
  });
});
