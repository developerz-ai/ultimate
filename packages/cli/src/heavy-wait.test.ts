// What a waiter is told and how long it stays: the line that says what to do, and `maxWaitMs`, the
// one bound on a queue that otherwise waits for as long as the holders run.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
// why: a temp ledger per test; Bun ships no mkdtemp.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { runnableHere } from './cli-runner';
import { waitLine } from './heavy';
import { joinQueue, lockPath, prepareLedger } from './heavy-files';
import type { TryLock } from './heavy-flock';
import { flockBinding } from './heavy-flock';
import type { LedgerWait } from './heavy-ledger';
import { reserve } from './heavy-ledger';

// flock(2) does not exist on Windows, where admission is off (`heavy-flock.ts`).
const NO_FLOCK = process.platform === 'win32';
const dirs: string[] = [];
const clocks: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const clock of clocks.splice(0)) clock.mockRestore();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-wait-'));
  dirs.push(dir);
  return dir;
};

const tryLock = async () => {
  const binding = await flockBinding();
  if (!binding.ok) expect.unreachable(binding.reason);
  return binding.tryLock;
};

const WAIT: LedgerWait = {
  needMb: 100,
  usedMb: 90,
  capacityMb: 100,
  position: 1,
  queued: 2,
  holds: [{ pid: 7, mb: 90, label: 'gate', cwd: '/w/app', at: 1000 }],
};

describe('the wait line', () => {
  test('names the holder and says the wait needs nothing from the reader', () => {
    const line = waitLine('x test unit', WAIT, 4000);
    expect(line).toContain('position 1 of 2');
    expect(line).toContain('gate (/w/app, 90 MB, 3s)');
    expect(line).toContain('leave it running; it starts by itself');
    // Spelled for whoever runs this process; `cmd-heavy.test.ts` pastes it where nothing is installed.
    expect(line).toContain(`(${runnableHere('x heavy status')})`);
  });

  test('with nobody holding yet it says an admission is under way, never "held by -"', () => {
    const line = waitLine('x test unit', { ...WAIT, usedMb: 0, holds: [] }, 4000);
    expect(line).toContain('admission in progress');
    expect(line).not.toContain('held by');
    expect(line).toContain('leave it running');
  });
});

describe('the wait line when the CPU is the reason', () => {
  test('says so, with the figure, and still says to leave it running', () => {
    const cpu = { source: 'psi', value: 95.8, limit: 80, busy: true } as const;
    const line = waitLine('x test unit', { ...WAIT, cpu }, 4000);
    expect(line).toContain('waits for CPU');
    expect(line).toContain('CPU pressure 96% (new runs wait at 80%)');
    expect(line).toContain('gate (/w/app');
    expect(line).toContain('leave it running');
  });
});

describe.skipIf(NO_FLOCK)('reserve with maxWaitMs', () => {
  const input = async (dir: string, label: string, maxWaitMs?: number) => ({
    dir,
    capacityMb: 10,
    unitMb: 10,
    units: 1,
    label,
    cwd: '/w',
    tryLock: await tryLock(),
    pollMs: 5,
    ...(maxWaitMs === undefined ? {} : { maxWaitMs }),
  });

  test('gives up with the coded error naming the holder, and leaves the queue', async () => {
    const dir = scratch();
    const holder = await reserve(await input(dir, 'holder'));
    const refused = await reserve(await input(dir, 'late', 20)).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'X_HEAVY_WAIT_EXPIRED' });
    expect((refused as { cause: string }).cause).toContain('holder');
    expect(readdirSync(join(dir, 'queue'))).toEqual([]);
    expect(readdirSync(join(dir, 'holds'))).toHaveLength(1);
    holder.release();
  });

  test('0 still admits a request that fits now', async () => {
    const held = await reserve(await input(scratch(), 'alone', 0));
    expect(held.units).toBe(1);
    held.release();
  });

  /** `performance.now` stands still, and goes on by what a test says. */
  const clockByHand = () => {
    // A whole number: five times 100 on top of a fraction is not always 500 more.
    let at = Math.ceil(performance.now());
    const clock = spyOn(performance, 'now').mockImplementation(() => at);
    clocks.push(clock);
    return { pass: (ms: number) => (at += ms) };
  };

  test('the wait for a place in the queue is part of it', async () => {
    const dir = scratch();
    prepareLedger(dir);
    const plan = await input(dir, 'next', 1_000);
    // Stopped while it joined, and so never done.
    const joining = await lockPath(join(dir, 'joining'), 'a stopped process', plan.tryLock);
    const clock = clockByHand();
    const slow: TryLock = (fd, shared) => {
      const got = plan.tryLock(fd, shared);
      // Each look at that lock takes a tenth of what this run may wait.
      if (!got && readdirSync(join(dir, 'queue')).length === 0) clock.pass(100);
      return got;
    };
    const held = await reserve({ ...plan, tryLock: slow });
    // Half of it went to that lock, and was counted.
    expect(held.waitedMs).toBe(500);
    held.release();
    joining.release();
  });

  /** Takes the file of whoever joins away before it has a place, `times` times. */
  const robbed = (
    dir: string,
    clock: ReturnType<typeof clockByHand>,
    lock: TryLock,
    times: number,
  ) => {
    const seen = { times: 0 };
    const tryIt: TryLock = (fd, shared) => {
      const got = lock(fd, shared);
      const joining = readdirSync(dir).filter((name) => name.startsWith('tmp-join-'));
      if (joining.length === 0 || seen.times === times) return got;
      for (const name of joining) rmSync(join(dir, name));
      seen.times += 1;
      clock.pass(300);
      return got;
    };
    return { seen, tryLock: tryIt };
  };

  test('and so is every try at one that another joiner took back', async () => {
    const dir = scratch();
    const clock = clockByHand();
    const plan = await input(dir, 'next', 1_000);
    const always = robbed(dir, clock, plan.tryLock, 20);
    const late = await reserve({ ...plan, tryLock: always.tryLock }).catch(
      (error: unknown) => error,
    );
    expect(late).toMatchObject({ code: 'X_HEAVY_WAIT_EXPIRED' });
    expect((late as { cause: string }).cause).toContain('needs 10 MB, was 1 of 1 in the queue');
    expect(always.seen.times).toBe(4);
    // `0` has asked for nothing yet when its file is taken.
    const once = robbed(dir, clock, plan.tryLock, 1);
    const held = await reserve({ ...plan, maxWaitMs: 0, tryLock: once.tryLock });
    expect([held.units, once.seen.times]).toEqual([1, 1]);
    held.release();
  });

  test('a time that ends between two tries leaves no second one', async () => {
    const dir = scratch();
    prepareLedger(dir);
    const clock = clockByHand();
    const entry = { pid: 1, mb: 1, label: 'next', cwd: '/w', at: 1 };
    const { tryLock: once } = robbed(dir, clock, await tryLock(), 1);
    // Asked for the length of the pause: time is left before it, and none after.
    const pause = () => {
      clock.pass(1_000);
      return 0;
    };
    expect(await joinQueue(dir, 'main', entry, once, performance.now() + 1_000, pause)).toBe(
      'over',
    );
    expect(readdirSync(join(dir, 'queue'))).toEqual([]);
  });

  test('a place that is free once it is over is not taken, but by the one attempt of 0', async () => {
    const dir = scratch();
    const clock = clockByHand();
    // The last thing asked before a place is given.
    const cpu = () => {
      clock.pass(1_000);
      return { source: 'psi', value: 1, limit: 80, busy: false } as const;
    };
    const late = await reserve({ ...(await input(dir, 'late', 1_000)), cpu }).catch(
      (error: unknown) => error,
    );
    expect(late).toMatchObject({ code: 'X_HEAVY_WAIT_EXPIRED' });
    expect([...readdirSync(join(dir, 'holds')), ...readdirSync(join(dir, 'queue'))]).toEqual([]);
    const once = await reserve({ ...(await input(dir, 'once', 0)), cpu });
    expect(once.units).toBe(1);
    once.release();
  });

  test('a holder that leaves in time admits the waiter', async () => {
    const dir = scratch();
    const holder = await reserve(await input(dir, 'holder'));
    const waiter = reserve({ ...(await input(dir, 'next', 30_000)), onWait: holder.release });
    const held = await waiter;
    expect(held.units).toBe(1);
    held.release();
  });
});
