// The ledger's guarantees are the kernel's, so these run real processes on real files: a fake flock
// would prove only the fake. Every wait is on a line a child printed, never on a guessed delay.

import { afterEach, describe, expect, test } from 'bun:test';
// why: temp directories, an append-only event log and a raw descriptor; Bun ships none of them.
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { basename, join } from 'node:path';
import { HeavyLedgerUnavailableError, HeavyWaitExpiredError } from './heavy-errors';
import { isHeld, prepareLedger, publishRevised } from './heavy-files';
import { flockBinding } from './heavy-flock';
import { readLedger, reserve, unitsThatFit } from './heavy-ledger';

// flock(2) does not exist on Windows, where admission is off (`heavy-flock.ts`).
const NO_FLOCK = process.platform === 'win32';
const FLOCK = join(import.meta.dir, 'heavy-flock.ts');
const LEDGER = join(import.meta.dir, 'heavy-ledger.ts');
const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-ledger-'));
  dirs.push(dir);
  return dir;
};
const started: { kill(signal: 'SIGKILL'): void }[] = [];
afterEach(() => {
  // A failed assertion must not leave a holder waiting forever behind the run's own pipes.
  for (const child of started.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tryLock = async () => {
  const binding = await flockBinding();
  if (!binding.ok) expect.unreachable(binding.reason);
  return binding.tryLock;
};

interface ChildPlan {
  readonly dir: string;
  readonly capacityMb: number;
  readonly mb: number;
  readonly label: string;
  /** Runs once admitted, as source text; the child then prints `held` and awaits it. */
  readonly body?: string;
  /** The CPU reads busy for as long as this file exists. */
  readonly busyWhile?: string;
}

function reserver(plan: ChildPlan) {
  const source = `
    import { flockBinding } from ${JSON.stringify(FLOCK)};
    import { reserve } from ${JSON.stringify(LEDGER)};
    import { appendFileSync, existsSync } from 'node:fs';
    const busyWhile = ${JSON.stringify(plan.busyWhile ?? null)};
    const cpu = busyWhile === null ? {} : { cpu: () => ({ source: 'psi', value: 99, limit: 80,
      busy: existsSync(busyWhile) }) };
    const { tryLock } = await flockBinding();
    const log = (line) => appendFileSync(${JSON.stringify(join(plan.dir, 'events'))}, line + '\\n');
    console.log('joining');
    const held = await reserve({ dir: ${JSON.stringify(plan.dir)}, capacityMb: ${plan.capacityMb},
      unitMb: ${plan.mb}, units: 1, label: ${JSON.stringify(plan.label)}, cwd: '/w', tryLock,
      pollMs: 5, ...cpu, onWait: (w) => console.log(w.cpu === undefined ? 'waiting' : 'waiting cpu') });
    log('+ ${plan.mb} ${plan.label}');
    console.log('held');
    // A settled sleep loop, never an unsettled top-level await: from Bun 1.5 that TLA drops the
    // process's flock, so a holder stops holding and waiters are admitted without ever waiting.
    ${plan.body ?? 'for (;;) await Bun.sleep(1_000);'}
    log('- ${plan.mb} ${plan.label}');
    held.release();
    process.exit(0);`;
  const child = Bun.spawn(['bun', '-e', source], { stdout: 'pipe', stderr: 'inherit' });
  started.push(child);
  const reader = child.stdout.getReader();
  let seen = '';
  const until = async (word: string): Promise<void> => {
    while (!seen.includes(word)) {
      const { value, done } = await reader.read();
      if (done) expect.unreachable(`the child exited before printing ${word}: ${seen}`);
      seen += new TextDecoder().decode(value);
    }
  };
  const untilAny = async (words: readonly string[]): Promise<string> => {
    for (;;) {
      const found = words.find((word) => seen.includes(word));
      if (found !== undefined) return found;
      const { value, done } = await reader.read();
      if (done) expect.unreachable(`the child exited before printing any of ${words.join()}`);
      seen += new TextDecoder().decode(value);
    }
  };
  return { child, until, untilAny, output: () => seen };
}

const events = (dir: string): string[] =>
  readFileSync(join(dir, 'events'), 'utf8').trim().split('\n');

describe.skipIf(NO_FLOCK)('reserve', () => {
  test('concurrent processes never sum past the capacity', async () => {
    const dir = scratch();
    const go = join(dir, 'go');
    // Every holder stays until all twelve have either been admitted or queued, so an admission
    // past the capacity cannot hide behind holders that happened to finish first.
    const children = Array.from({ length: 12 }, (_, at) =>
      reserver({
        dir,
        capacityMb: 100,
        mb: 40,
        label: `c${String(at)}`,
        body: `while (!(await Bun.file(${JSON.stringify(go)}).exists())) await Bun.sleep(5);`,
      }),
    );
    await Promise.all(children.map((one) => one.untilAny(['held', 'waiting'])));
    // A child that said `waiting` may be admitted a moment later, so the two holders are awaited
    // rather than read off each child's first word. Each logs its admission before saying `held`.
    const { promise: twoHeld, resolve } = Promise.withResolvers<void>();
    let admitted = 0;
    const allHeld = children.map(async (one) => {
      await one.until('held');
      admitted += 1;
      if (admitted === 2) resolve();
    });
    await twoHeld;
    expect(events(dir)).toHaveLength(2);
    await Bun.write(go, '');
    await Promise.all([...allHeld, ...children.map((one) => one.child.exited)]);
    let used = 0;
    let peak = 0;
    for (const line of events(dir)) {
      used += line.startsWith('+') ? 40 : -40;
      peak = Math.max(peak, used);
    }
    expect(events(dir)).toHaveLength(24);
    expect(peak).toBe(80);
    expect(readdirSync(join(dir, 'holds'))).toEqual([]);
  }, 60_000);

  test('kill -9 of a holder frees its share at once, with its file still on disk', async () => {
    const dir = scratch();
    const holder = reserver({ dir, capacityMb: 10, mb: 10, label: 'holder' });
    await holder.until('held');
    const waiter = reserver({ dir, capacityMb: 10, mb: 10, label: 'waiter', body: '' });
    await waiter.until('waiting');
    holder.child.kill('SIGKILL');
    expect(await waiter.child.exited).toBe(0);
    expect(events(dir)).toEqual(['+ 10 holder', '+ 10 waiter', '- 10 waiter']);
  }, 30_000);

  test('kill -9 of the waiter at the head lets the one behind it through', async () => {
    const dir = scratch();
    const holder = reserver({ dir, capacityMb: 10, mb: 10, label: 'holder' });
    await holder.until('held');
    const head = reserver({ dir, capacityMb: 10, mb: 10, label: 'head' });
    await head.until('waiting');
    const next = reserver({ dir, capacityMb: 10, mb: 10, label: 'next', body: '' });
    await next.until('waiting');
    head.child.kill('SIGKILL');
    await head.child.exited;
    holder.child.kill('SIGKILL');
    expect(await next.child.exited).toBe(0);
    expect(events(dir)).not.toContain('+ 10 head');
  }, 30_000);

  test('first come, first served: a small request does not pass a big one', async () => {
    const dir = scratch();
    const holder = reserver({ dir, capacityMb: 100, mb: 60, label: 'holder' });
    await holder.until('held');
    const big = reserver({ dir, capacityMb: 100, mb: 80, label: 'big', body: '' });
    await big.until('waiting');
    // 30 MB fits beside the holder right now; only the queue keeps it behind `big`.
    const small = reserver({ dir, capacityMb: 100, mb: 30, label: 'small', body: '' });
    await small.until('waiting');
    expect(events(dir)).toEqual(['+ 60 holder']);
    holder.child.kill('SIGKILL');
    await Promise.all([big.child.exited, small.child.exited]);
    expect(events(dir).slice(1, 3)).toEqual(['+ 80 big', '- 80 big']);
    expect(events(dir)[3]).toBe('+ 30 small');
  }, 30_000);

  test('a child of the holder does not keep its lock alive', async () => {
    const dir = scratch();
    const holder = reserver({
      dir,
      capacityMb: 10,
      mb: 10,
      label: 'holder',
      body: `const kid = Bun.spawn(['sleep', '30'], { stdio: ['ignore', 'ignore', 'ignore'] });
             console.log('kid ' + kid.pid + ' .'); for (;;) await Bun.sleep(1_000);`,
    });
    await holder.until(' .');
    holder.child.kill('SIGKILL');
    await holder.child.exited;
    expect(readLedger(dir, await tryLock()).holds).toEqual([]);
  }, 30_000);

  test('a child handed the locked descriptor keeps the reservation after kill -9', async () => {
    const dir = scratch();
    const holder = reserver({
      dir,
      capacityMb: 10,
      mb: 10,
      label: 'holder',
      body: `const kid = Bun.spawn(['sleep', '30'], {
               stdio: ['ignore', 'ignore', 'ignore', held.fd] });
             console.log('kid ' + kid.pid + ' .'); for (;;) await Bun.sleep(1_000);`,
    });
    await holder.until(' .');
    const pid = Number(/kid (\d+) \./.exec(holder.output())?.[1]);
    holder.child.kill('SIGKILL');
    await holder.child.exited;
    const lock = await tryLock();
    expect(readLedger(dir, lock).holds.map((entry) => entry.label)).toEqual(['holder']);
    process.kill(pid, 'SIGKILL');
    while (readLedger(dir, lock).holds.length > 0) await new Promise(setImmediate);
  }, 30_000);

  test('a busy CPU holds back a run that fits, until it calms; alone, a run goes anyway', async () => {
    const dir = scratch();
    const busyWhile = join(dir, 'busy');
    writeFileSync(busyWhile, '');
    // Nothing admitted: pressure from outside the ledger must not stop the first run.
    const first = reserver({ dir, capacityMb: 100, mb: 10, label: 'first', busyWhile });
    await first.until('held');
    const second = reserver({ dir, capacityMb: 100, mb: 10, label: 'second', busyWhile });
    await second.until('waiting cpu');
    // Behind the head, memory to spare: the line names the CPU, not a holder that is not the cause.
    const third = reserver({ dir, capacityMb: 100, mb: 10, label: 'third', busyWhile });
    await third.until('waiting cpu');
    expect(events(dir)).toEqual(['+ 10 first']);
    rmSync(busyWhile);
    await third.until('held');
    // Admission order is the ledger's own: each child appends to `events` after `reserve()` returns,
    // so that file orders their appends, not their admissions (#1239).
    // `at` is the admission instant, in ms: FIFO is first <= second <= third, and a same-ms tie is
    // no violation, so no tiebreak is invented (hold file names are random).
    const at = new Map(readLedger(dir, await tryLock()).holds.map((hold) => [hold.label, hold.at]));
    expect([...at.keys()].toSorted()).toEqual(['first', 'second', 'third']);
    const [one, two, three] = ['first', 'second', 'third'].map(
      (label) => at.get(label) ?? Number.NaN,
    );
    expect(one).toBeLessThanOrEqual(two as number);
    expect(two).toBeLessThanOrEqual(three as number);
    for (const held of [first, second, third]) held.child.kill('SIGKILL');
    await Promise.all([first.child.exited, second.child.exited, third.child.exited]);
  }, 30_000);

  test('a request over the capacity runs alone instead of being refused', async () => {
    const dir = scratch();
    const huge = reserver({ dir, capacityMb: 10, mb: 50, label: 'huge', body: '' });
    expect(await huge.child.exited).toBe(0);
    expect(events(dir)[0]).toBe('+ 50 huge');
  }, 30_000);

  test('the view shows a live holder and a live waiter, oldest first', async () => {
    const dir = scratch();
    const holder = reserver({ dir, capacityMb: 10, mb: 10, label: 'holder' });
    await holder.until('held');
    const waiter = reserver({ dir, capacityMb: 10, mb: 5, label: 'waiter' });
    await waiter.until('waiting');
    const view = readLedger(dir, await tryLock());
    expect(view.holds.map((entry) => entry.label)).toEqual(['holder']);
    expect(view.queue.map((entry) => entry.label)).toEqual(['waiter']);
    holder.child.kill('SIGKILL');
    waiter.child.kill('SIGKILL');
    await Promise.all([holder.child.exited, waiter.child.exited]);
  }, 30_000);

  // A rewrite that failed part way leaves a live hold that does not parse: admission charges it the
  // whole capacity rather than skipping it and admitting past memory it cannot see.
  test('a live hold that does not parse is charged the whole capacity', async () => {
    const dir = scratch();
    const lock = await tryLock();
    prepareLedger(dir);
    const path = join(dir, 'holds', 'torn');
    writeFileSync(path, '{"pid":1,"mb":768,"label":"x"');
    const fd = openSync(path, 'r');
    try {
      expect(lock(fd)).toBe(true);
      const admitted = reserve({
        dir,
        capacityMb: 10,
        unitMb: 1,
        units: 1,
        label: 'next',
        cwd: '/w',
        tryLock: lock,
        maxWaitMs: 0,
      });
      await expect(admitted).rejects.toBeInstanceOf(HeavyWaitExpiredError);
    } finally {
      closeSync(fd);
    }
  });
});

describe('unitsThatFit', () => {
  const base = { capacityMb: 100, unitMb: 30, units: 3, minUnits: 1 };
  test('narrows to what is free, down to the minimum', () => {
    expect(unitsThatFit({ ...base, usedMb: 0 })).toBe(3);
    expect(unitsThatFit({ ...base, usedMb: 50 })).toBe(1);
    expect(unitsThatFit({ ...base, usedMb: 80 })).toBe(0);
  });
  test('an exact request takes all of it or waits', () => {
    expect(unitsThatFit({ ...base, minUnits: 3, usedMb: 50 })).toBe(0);
  });
  test('a unit over the capacity is granted once the ledger is empty', () => {
    expect(unitsThatFit({ ...base, unitMb: 500, usedMb: 0 })).toBe(1);
    expect(unitsThatFit({ ...base, unitMb: 500, usedMb: 1 })).toBe(0);
  });
});

// A shrink publishes a live hold's smaller document while `x heavy status` and admission read it:
// a reader mid-update sees the old charge or the new one, never a torn one that parses smaller
// (200 cut to 150 reads 100 with one digit down), and the locked file never changes inode.
describe('publishRevised', () => {
  const admitted = async (dir: string) => {
    const hold = await reserve({
      dir,
      capacityMb: 1000,
      unitMb: 50,
      units: 4,
      label: 'shrinking',
      cwd: '/w',
      tryLock: await tryLock(),
    });
    started.push({ kill: () => hold.release() });
    return { hold, name: basename(hold.path) };
  };
  const charges = async (dir: string) =>
    readLedger(dir, await tryLock()).holds.map((one) => one.mb);
  const doc = (mb: number) => JSON.stringify({ pid: 1, mb, label: 'shrinking', cwd: '/w', at: 1 });

  test('a reader mid-update sees the old charge, then the new one', async () => {
    const dir = scratch();
    const { hold, name } = await admitted(dir);
    const inode = statSync(hold.path).ino;
    const seen: number[] = [];
    const lock = await tryLock();
    publishRevised(dir, name, doc(150), (fd, text) => {
      writeSync(fd, text.slice(0, text.indexOf('150') + 1));
      seen.push(...readLedger(dir, lock).holds.map((one) => one.mb));
      writeSync(fd, text.slice(text.indexOf('150') + 1));
      seen.push(...readLedger(dir, lock).holds.map((one) => one.mb));
    });
    expect(seen).toEqual([200, 200]);
    expect(await charges(dir)).toEqual([150]);
    expect(statSync(hold.path).ino).toBe(inode);
    expect(isHeld(hold.path, lock)).toBe(true);
    hold.release();
  });

  test('a write that stops part way leaves the old charge and no temp file', async () => {
    const dir = scratch();
    const { hold, name } = await admitted(dir);
    const torn = () =>
      publishRevised(dir, name, doc(150), (fd, text) => {
        writeSync(fd, text.slice(0, text.indexOf('150') + 1));
        throw new HeavyLedgerUnavailableError('the disk filled');
      });
    expect(torn).toThrow('X_HEAVY_LEDGER_UNAVAILABLE');
    expect(await charges(dir)).toEqual([200]);
    expect(readdirSync(dir).filter((one) => one.startsWith('tmp-'))).toEqual([]);
    hold.release();
  });

  test('a released hold takes its revision with it', async () => {
    const dir = scratch();
    const { hold, name } = await admitted(dir);
    publishRevised(dir, name, doc(150));
    expect(readdirSync(join(dir, 'revised'))).toEqual([name]);
    hold.release();
    expect(readdirSync(join(dir, 'revised'))).toEqual([]);
  });

  test("a dead hold's revision is swept with it", async () => {
    const dir = scratch();
    prepareLedger(dir);
    writeFileSync(join(dir, 'holds', 'dead'), doc(200));
    publishRevised(dir, 'dead', doc(150));
    const next = await reserve({
      dir,
      capacityMb: 10,
      unitMb: 1,
      units: 1,
      label: 'next',
      cwd: '/w',
      tryLock: await tryLock(),
    });
    expect(readdirSync(join(dir, 'revised'))).toEqual([]);
    next.release();
  });

  test('a revision whose hold is gone is swept under the gate', async () => {
    const dir = scratch();
    prepareLedger(dir);
    publishRevised(dir, 'orphan', doc(150));
    const next = await reserve({
      dir,
      capacityMb: 10,
      unitMb: 1,
      units: 1,
      label: 'next',
      cwd: '/w',
      tryLock: await tryLock(),
    });
    expect(readdirSync(join(dir, 'revised'))).toEqual([]);
    next.release();
  });
});
