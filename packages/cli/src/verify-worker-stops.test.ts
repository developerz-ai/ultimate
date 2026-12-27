// Only a worker-stop line printed after the guard's kill, no more of them than the live workers it
// killed under that run, is the guard's stop; every other SIGKILL line is the run's own crash.

import { describe, expect, test } from 'bun:test';
import { exec } from './exec';
import { guardStep } from './verify-deadline';
import { gateStops, unnamedStops, workerStopPath } from './verify-worker-stops';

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

describe('unnamedStops', () => {
  test('the guard counts them: two workers killed, one named', async () => {
    const guard = guardStep(exec, `unit@${crypto.randomUUID()}`, {});
    // What it tells a worker by is its flag, which the parent's own line must not hold: that one
    // speaks once both are gone, as bun does.
    const worker = `"${process.execPath}" -e 'console.log("up"); setTimeout(() => {}, 60_000)' x "$flag-worker"`;
    const script = `flag=--test; ${worker} & ${worker} & wait; echo '${crash('a.test.ts')}'`;
    let up = '';
    const run = guard.runner(['sh', '-c', script], {
      cwd: import.meta.dir,
      onOutput: (_stream, text) => {
        up += text;
      },
    });
    // real-clock: two processes start on their own time
    for (let turn = 0; turn < 1_200 && up !== 'up\nup\n'; turn += 1) await Bun.sleep(25);
    const { inFlight } = await guard.expire();
    await run;
    expect(inFlight[0]).toMatchObject({ gateStops: ['a.test.ts'], unnamedStops: 1 });
  }, 60_000);

  test('is the killed workers the run printed no word of', () => {
    const early = 'warn: test worker 1 exited during startup (SIGKILL), retrying';
    const again = 'error: test worker 1 exited during startup (SIGKILL) 2 times';
    expect(unnamedStops(`${crash('a.test.ts')}\n${early}\n${again}`, 3)).toBe(0);
    expect(unnamedStops(`${crash('a.test.ts')}\n${early}\n${again}`, 5)).toBe(2);
    // To the line, of the last one bun starts when no file is left: neither a warning nor an error.
    const bare = 'test worker 2 exited during startup (SIGKILL)';
    expect(unnamedStops(`${crash('a.test.ts')}\n${bare}`, 2)).toBe(0);
    expect(unnamedStops(`a test said: ${bare}`, 1)).toBe(1);
    expect(unnamedStops('', 1)).toBe(1);
    // More said than were stopped: one had died before, and the others may still be missing one.
    expect(unnamedStops(`${crash('oom.test.ts')}\n${crash('a.test.ts')}`, 1)).toBe(1);
    expect(unnamedStops(crash('oom.test.ts'), 0)).toBe(0);
  });
});
