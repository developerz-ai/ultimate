// The checkpoint takes the queue early and never twice: a drained task is skipped by the real one.

import { describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import { microtaskCheckpoint } from './island-microtasks';

describe('microtaskCheckpoint', () => {
  test('drain runs what was queued, in order, including what those queue', () => {
    const ran: string[] = [];
    const checkpoint = microtaskCheckpoint(() => undefined);
    checkpoint.queueMicrotask(() => {
      ran.push('a');
      checkpoint.queueMicrotask(() => ran.push('c'));
    });
    checkpoint.queueMicrotask(() => ran.push('b'));
    expect(ran).toEqual([]);

    checkpoint.drain();

    expect(ran).toEqual(['a', 'b', 'c']);
  });

  test('a task drained early is not run again by the real queue', async () => {
    let runs = 0;
    const checkpoint = microtaskCheckpoint();
    checkpoint.queueMicrotask(() => {
      runs += 1;
    });
    checkpoint.drain();
    await Promise.resolve();

    expect(runs).toBe(1);
  });

  test('without a drain, the real queue still runs every task once', async () => {
    let runs = 0;
    const checkpoint = microtaskCheckpoint();
    checkpoint.queueMicrotask(() => {
      runs += 1;
    });
    await Promise.resolve();
    checkpoint.drain();

    expect(runs).toBe(1);
  });

  test('the native queue retains Promise ordering when the checkpoint does not drain early', async () => {
    const ran: string[] = [];
    const checkpoint = microtaskCheckpoint();
    void Promise.resolve().then(() => ran.push('promise'));
    checkpoint.queueMicrotask(() => ran.push('explicit'));

    await Promise.resolve();
    expect(ran).toEqual(['promise', 'explicit']);
  });

  test('a task that throws reaches the drain caller, and the rest still run later', async () => {
    const ran: string[] = [];
    const checkpoint = microtaskCheckpoint();
    checkpoint.queueMicrotask(() => {
      throw new UltimateError({ code: 'X_INVARIANT', cause: 'the handler failed', fix: 'none' });
    });
    checkpoint.queueMicrotask(() => ran.push('after'));

    expect(() => checkpoint.drain()).toThrow('the handler failed');
    await Promise.resolve();
    expect(ran).toEqual(['after']);
  });
});
