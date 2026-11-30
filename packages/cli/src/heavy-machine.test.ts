// The inputs admission is computed from: the capacity, the core cap. The cgroup bound is
// `memory-limit.test.ts`'s.

import { describe, expect, test } from 'bun:test';
import { defaultLedgerDir, describeEntry } from './heavy';
import {
  BUSY_CORE_FLOOR,
  coreCap,
  LOCAL_CORE_CAP,
  nativeToolEnv,
  parseRunnable,
} from './heavy-cores';
import { CI_RUNNER_ENV, ciRunner, isCi } from './heavy-env';
import { flockBinding } from './heavy-flock';
import { CGROUP_MARGIN_BYTES, ledgerCapacityMb } from './heavy-memory';
import { availableMemoryBytes } from './memory-limit';
import { raceDeadline } from './verify-deadline';

const files = (table: Record<string, string>) => (path: string) => table[path];
const GIB = 2 ** 30;
const host = (gib: number) => ({ bytes: gib * GIB, source: 'machine' as const });
const capped = (gib: number) => ({ bytes: gib * GIB, source: 'cgroup' as const });

describe('memory', () => {
  test('the capacity is half, an override replaces it, and 0 is off', () => {
    expect(ledgerCapacityMb({}, host(32))).toBe(16_384);
    expect(ledgerCapacityMb({ ULTIMATE_HEAVY_MEMORY: '8g' }, host(32))).toBe(8192);
    expect(ledgerCapacityMb({ ULTIMATE_HEAVY_MEMORY: '0' }, host(32))).toBe(0);
  });
  // A cgroup cap is the run's own budget: the whole of it less the measured margin, never half.
  test('under a cgroup cap the ledger admits the cap less the margin', () => {
    expect(ledgerCapacityMb({}, capped(10))).toBe((10 * GIB - CGROUP_MARGIN_BYTES) / 2 ** 20);
    expect(ledgerCapacityMb({}, capped(8))).toBe((8 * GIB - CGROUP_MARGIN_BYTES) / 2 ** 20);
    // A cap at or under the margin still admits: zero would mean "off", and an off ledger takes
    // no checkout lock, so two compilers would race one `dist/`.
    expect(ledgerCapacityMb({}, capped(2.5))).toBe(1);
    expect(ledgerCapacityMb({}, capped(1))).toBe(1);
    // An override still wins.
    expect(ledgerCapacityMb({ ULTIMATE_HEAVY_MEMORY: '3g' }, capped(10))).toBe(3072);
  });
  test('a bad override is coded', () => {
    expect(() => ledgerCapacityMb({ ULTIMATE_HEAVY_MEMORY: 'lots' })).toThrow(
      expect.objectContaining({ code: 'X_HEAVY_MEMORY_INVALID' }),
    );
  });
  test('MemAvailable is what a new process can get', () => {
    expect(availableMemoryBytes(files({ '/proc/meminfo': 'MemAvailable:  1024 kB\n' }))).toBe(
      2 ** 20,
    );
  });
});

describe('cores', () => {
  test('a quiet box gets the local cap, never more cores than exist', () => {
    expect(coreCap({}, 16, 0)).toBe(LOCAL_CORE_CAP);
    expect(coreCap({}, 1, 0)).toBe(1);
  });
  test('other runnable tasks shrink it to the floor', () => {
    expect(coreCap({}, 8, 5)).toBe(3);
    expect(coreCap({}, 8, 85)).toBe(BUSY_CORE_FLOOR);
  });
  test('a CI runner has no ceiling and an override wins', () => {
    expect(coreCap({ GITHUB_ACTIONS: 'true' }, 8, 85)).toBeUndefined();
    expect(coreCap({ ULTIMATE_HEAVY_CORES: '6' }, 8, 85)).toBe(6);
  });
  // A dev shell or an agent fleet may export CI=true; only the runner's own variable means the
  // whole machine is this run's (owner, 2026-11-30).
  test('a plain CI=true is a shared box: it keeps the local ceiling', () => {
    expect(coreCap({ CI: 'true' }, 8, 0)).toBe(LOCAL_CORE_CAP);
  });
  test("a CI runner is named by its provider's own variable", () => {
    expect(ciRunner({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(ciRunner({ GITLAB_CI: 'true' })).toBe(true);
    expect(ciRunner({ BUILDKITE: 'true' })).toBe(true);
    expect(ciRunner({ CI: 'true' })).toBe(false);
    expect(ciRunner({ GITHUB_ACTIONS: 'false' })).toBe(false);
    expect(ciRunner({ GITHUB_ACTIONS: '' })).toBe(false);
    for (const name of CI_RUNNER_ENV) expect(ciRunner({ [name]: 'true' })).toBe(true);
  });
  test('CI is off for its false spellings', () => {
    expect(isCi({ CI: 'false' })).toBe(false);
    expect(isCi({ CI: '0' })).toBe(false);
    expect(isCi({ CI: '1' })).toBe(true);
  });
  test('the runnable count is the fourth field of loadavg', () => {
    expect(parseRunnable('0.5 0.6 0.7 12/1445 999\n')).toBe(12);
    expect(parseRunnable('garbled')).toBeUndefined();
  });
  test('an exported thread count is never overridden', () => {
    expect(nativeToolEnv({ GOMAXPROCS: '9' }, 4)).toEqual({ RAYON_NUM_THREADS: '4' });
    expect(nativeToolEnv({}, undefined)).toEqual({});
  });
});

describe('the rest of admission', () => {
  test('a platform with no flock says so instead of faking a lock', async () => {
    expect(await flockBinding('win32')).toEqual({
      ok: false,
      reason: 'flock(2) does not exist on win32',
    });
  });
  test('a holder is named by the end of its directory, with its size and age', () => {
    const cwd = `/${'deep/'.repeat(30)}my-checkout`;
    const entry = { pid: 1, mb: 512, label: 'x test', cwd, at: 1_000 };
    const line = describeEntry(entry, 61_000);
    expect(line).toContain('my-checkout, 512 MB, 1m00s');
    expect(line.length).toBeLessThan(90);
  });

  test('the ledger path never reads TMPDIR', () => {
    expect(defaultLedgerDir(1000)).toBe('/tmp/ultimate-heavy-1000');
  });
  test('time queued for the machine does not count against a step deadline', async () => {
    let finish: (value: string) => void = () => undefined;
    const work = new Promise<string>((resolve) => {
      finish = resolve;
    });
    let reads = 0;
    // The deadline fires, reads an hour of queueing, re-arms, and the work then finishes.
    const waited = (): number => {
      reads += 1;
      if (reads === 2) finish('done');
      return reads === 1 ? 0 : 3_600_000;
    };
    expect(await raceDeadline(work, 1, waited)).toEqual({ timedOut: false, value: 'done' });
  });
  test('a step that runs out of its own time still times out', async () => {
    const raced = await raceDeadline(new Promise(() => undefined), 10, () => 0);
    expect(raced).toEqual({ timedOut: true });
  });
});
