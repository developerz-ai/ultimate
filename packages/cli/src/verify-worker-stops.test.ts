// Only a worker-stop line printed after the guard's kill, no more of them than the live workers it
// killed under that run, is the guard's stop; every other SIGKILL line is the run's own crash.

import { describe, expect, test } from 'bun:test';
import { gateStops, workerStopPath } from './verify-worker-stops';

const crash = (file: string, signal = 'SIGKILL'): string => `✗ ${file} (worker crashed: ${signal})`;

describe('workerStopPath', () => {
  test('names the file of a SIGKILL worker-stop line, in any reporter’s indentation', () => {
    expect(workerStopPath(crash('a.test.ts'))).toBe('a.test.ts');
    expect(workerStopPath(`  ${crash('src/my app/b.test.ts')}  `)).toBe('src/my app/b.test.ts');
  });

  test('is nothing for another signal or any other line', () => {
    expect(workerStopPath(crash('a.test.ts', 'SIGSEGV'))).toBeUndefined();
    expect(workerStopPath('a.test.ts:')).toBeUndefined();
  });
});

describe('gateStops', () => {
  test('the stops the run printed after the kill, one per live worker it killed', () => {
    expect(gateStops(`${crash('a.test.ts')}\n${crash('b.test.ts')}`, 2)).toEqual([
      'a.test.ts',
      'b.test.ts',
    ]);
  });

  test('no live worker killed under the run is no stop, whatever it printed', () => {
    expect(gateStops(crash('a.test.ts'), 0)).toEqual([]);
  });

  // A worker the OOM killer took a moment before the kill is reaped, and reported, first.
  test('more stop lines after the kill than workers it found alive: the last ones are its own', () => {
    expect(gateStops(`${crash('oom.test.ts')}\n${crash('stuck.test.ts')}`, 1)).toEqual([
      'stuck.test.ts',
    ]);
  });

  // The coordinator may die before it reports the worker the kill stopped: nothing is claimed,
  // and the earlier OOM line — not in what it printed after the kill — is never borrowed.
  test('a kill the run never reported claims nothing', () => {
    expect(gateStops('', 1)).toEqual([]);
    expect(gateStops(crash('a.test.ts', 'SIGSEGV'), 1)).toEqual([]);
  });
});
