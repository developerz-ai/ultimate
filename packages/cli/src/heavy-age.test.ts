// How long an entry of the ledger has stood there, once the wall clock was set: counted from the
// machine's start where the entry says when that was, and said to be unknown where nothing can tell.

import { afterEach, describe, expect, test } from 'bun:test';
// why: a temp ledger and a raw locked descriptor; Bun ships neither primitive.
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { heavySpec } from './cmd-heavy-spec';
import { heavyStatus } from './cmd-heavy-status';
import { exec } from './exec';
import { ageMsOf, machineUpMs } from './heavy-age';
import { CI_RUNNER_ENV } from './heavy-env';
import { prepareLedger } from './heavy-files';
import { flockBinding } from './heavy-flock';
import { parseArgs } from './parse';

const HOUR = 3_600_000;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

/** A ledger whose main line has these waiters, and what `x heavy status` answers of it. */
async function statusWith(waiters: readonly Readonly<Record<string, number>>[]) {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-age-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  prepareLedger(dir);
  const binding = await flockBinding();
  if (!binding.ok) return expect.unreachable(binding.reason);
  for (const [at, times] of waiters.entries()) {
    const fd = openSync(join(dir, 'queue', `00000000000000${String(at)}-${String(at)}`), 'wx');
    cleanups.push(() => closeSync(fd));
    expect(binding.tryLock(fd)).toBe(true);
    writeSync(fd, JSON.stringify({ pid: 1, mb: 1, label: `w${String(at)}`, cwd: '/w', ...times }));
  }
  const { CI: _ci, ULTIMATE_HEAVY_HOLD: _hold, ...env } = Bun.env;
  for (const name of CI_RUNNER_ENV) delete env[name];
  const result = await heavyStatus({
    args: parseArgs(['heavy', 'status'], [heavySpec]),
    cwd: import.meta.dir,
    runner: exec,
    env: { ...env, ULTIMATE_HEAVY_DIR: dir, ULTIMATE_HEAVY_MEMORY: '12g' },
    bunVersion: Bun.version,
  });
  const { queue, oldestWaitMs } = result.data as {
    readonly queue: readonly { readonly ageMs: number }[];
    readonly oldestWaitMs: number | null;
  };
  return { ages: queue.map((one) => one.ageMs), oldestWaitMs, text: result.lines?.join('\n') };
}

describe.skipIf(process.platform === 'win32')('after the clock was set back an hour', () => {
  test.skipIf(machineUpMs() === undefined)('a waiter is as old as the machine says', async () => {
    const up = (machineUpMs() ?? 0) - 90_000;
    const { ages, oldestWaitMs, text } = await statusWith([{ at: Date.now() + HOUR, up }]);
    expect(oldestWaitMs).toBeGreaterThanOrEqual(90_000);
    expect(oldestWaitMs).toBeLessThan(HOUR);
    expect([oldestWaitMs]).toEqual(ages);
    expect(text).toMatch(/oldest waiting 1m\d\ds$/m);
    expect(text).toMatch(/queued 1: w0 \(\/w, 1 MB, 1m\d\ds\)/);
  });

  // As a version before this one writes it, and any where the system does not say how long it runs.
  test('one that has only the time of day is of no known age: `?`, and 0 in the JSON as in 33.3', async () => {
    const { ages, oldestWaitMs, text } = await statusWith([{ at: Date.now() + HOUR }]);
    expect([ages, oldestWaitMs]).toEqual([[0], 0]);
    expect(text).toMatch(/oldest waiting \?$/m);
    expect(text).toContain('queued 1: w0 (/w, 1 MB, ?)');
  });
});

describe('the age of an entry', () => {
  test('is counted from the start of the machine, whatever the time of day', () => {
    expect(ageMsOf({ at: 5 * HOUR, up: 1_000 }, 4 * HOUR, 4_000)).toBe(3_000);
    expect(ageMsOf({ at: HOUR, up: 1_000 }, 5 * HOUR, 4_000)).toBe(3_000);
  });
  test('and by the time of day where one of the two does not say', () => {
    expect(ageMsOf({ at: 1_000 }, 4_000, 9_000)).toBe(3_000);
    expect(ageMsOf({ at: 1_000, up: 1 }, 4_000, undefined)).toBe(3_000);
    expect(ageMsOf({ at: 4_000 }, 1_000, 9_000)).toBeUndefined();
  });
  // Another machine's, or this one's from before it was started again.
  test('a start that is later than now is none', () => {
    expect(ageMsOf({ at: 1_000, up: 9_000 }, 4_000, 5_000)).toBe(3_000);
  });
});
