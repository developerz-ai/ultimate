// The ledger's guarantees are the kernel's, so these run real processes on real files: a fake flock
// would prove only the fake. Every wait is on a line a child printed, never on a guessed delay.

import { afterEach, describe, expect, test } from 'bun:test';
// why: temp directories, an append-only event log and a raw descriptor; Bun ships none of them.
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { HeavyWaitExpiredError } from './heavy-errors';
import { lockPath, prepareLedger } from './heavy-files';
import { flockBinding } from './heavy-flock';
import { isStopped } from './heavy-holders';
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
  /** Runs just before it joins, as source text. */
  readonly before?: string;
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
    ${plan.before ?? ''}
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

  // The descriptor is the reservation, and a command's background child has it: `release` unlinked the
  // file all the same, and the memory was given out twice.
  test('a process the command left running keeps the reservation until it ends', async () => {
    const dir = scratch();
    const lock = await tryLock();
    const run = { dir, capacityMb: 10, unitMb: 8, units: 1, cwd: '/w', pollMs: 5, tryLock: lock };
    const held = await reserve({ ...run, label: 'left a daemon' });
    const daemon = Bun.spawn(['sleep', '30'], { stdio: ['ignore', 'ignore', 'ignore', held.fd] });
    started.push(daemon);
    held.release();
    expect(readLedger(dir, lock).holds.map((one) => one.label)).toEqual(['left a daemon']);
    await expect(reserve({ ...run, label: 'next', maxWaitMs: 0 })).rejects.toBeInstanceOf(
      HeavyWaitExpiredError,
    );
    daemon.kill('SIGKILL');
    await daemon.exited;
    (await reserve({ ...run, label: 'next' })).release();
    // Nobody has it: the file goes with the last of them.
    expect(readdirSync(join(dir, 'holds'))).toEqual([]);
  }, 30_000);

  test('a request over the capacity runs alone instead of being refused', async () => {
    const dir = scratch();
    const huge = reserver({ dir, capacityMb: 10, mb: 50, label: 'huge', body: '' });
    expect(await huge.child.exited).toBe(0);
    expect(events(dir)[0]).toBe('+ 50 huge');
  }, 30_000);

  // A name says when its owner joined, so nobody may take an earlier one once a later one is seen:
  // the one who paused between the two passed everybody who had joined meanwhile.
  test('no one joins between a place being chosen and being seen', async () => {
    const dir = scratch();
    const lock = await tryLock();
    prepareLedger(dir);
    const holder = reserver({ dir, capacityMb: 10, mb: 10, label: 'holder' });
    await holder.until('held');
    const refused = join(dir, 'refused');
    const seen = join(dir, 'seen');
    const queued = (): number => readdirSync(join(dir, 'queue')).length;
    let passed: boolean | undefined;
    let told = false;
    let other: ReturnType<typeof reserver> | undefined;
    const paused: typeof lock = (fd) => {
      // The first lock taken with a file made and nothing to see of it yet: this run's own ticket.
      const joining = readdirSync(dir).some((name) => name.startsWith('tmp-join-'));
      if (joining && passed === undefined) {
        // It looks at its clock after every try at the lock. That one stands still until `seen`, so it
        // never gives the lock up, however long this process is off the CPU; and after so many looks
        // it says that it was refused.
        const before = `const real = performance.now.bind(performance); const start = real();
          let looks = 0;
          performance.now = () => {
            if (++looks === 20) appendFileSync(${JSON.stringify(refused)}, '');
            return existsSync(${JSON.stringify(seen)}) ? real() : start;
          };`;
        other = reserver({ dir, capacityMb: 10, mb: 5, label: 'second', before });
        for (const end = performance.now() + 20_000; performance.now() < end; ) {
          if (existsSync(refused) || queued() > 0) break;
          // real-clock: another process joins meanwhile, and a lock is taken without a turn
          Bun.sleepSync(5);
        }
        passed = queued() > 0;
        told = existsSync(refused);
        writeFileSync(seen, '');
      }
      return lock(fd);
    };
    const common = { dir, capacityMb: 10, unitMb: 5, units: 1, cwd: '/w', pollMs: 5 };
    const first = reserve({ ...common, label: 'first', tryLock: paused });
    // real-clock: the second one stands in line when its process gets there
    while (queued() < 2) await Bun.sleep(5);
    expect(passed).toBe(false);
    // And it was at the lock all the while, not still on its way there.
    expect(told).toBe(true);
    expect(readLedger(dir, lock).queue.map((entry) => entry.label)).toEqual(['first', 'second']);
    holder.child.kill('SIGKILL');
    (await first).release();
    await other?.until('held');
  }, 40_000);

  // The lock is there for the order alone. A process stopped inside it (Ctrl-Z, a paused container)
  // keeps it for as long as it stands, and everybody after it waited with no word and no deadline.
  test('one that stops while it takes its place holds nobody else up', async () => {
    const dir = scratch();
    const lock = await tryLock();
    prepareLedger(dir);
    const stopped = await lockPath(join(dir, 'joining'), 'a stopped process', lock);
    const run = { dir, capacityMb: 10, unitMb: 10, units: 1, cwd: '/w', pollMs: 5, tryLock: lock };
    const held = await reserve({ ...run, label: 'next' });
    await expect(reserve({ ...run, label: 'after', maxWaitMs: 100 })).rejects.toBeInstanceOf(
      HeavyWaitExpiredError,
    );
    held.release();
    stopped.release();
  }, 10_000);

  // And a place is only what is seen of it: one stopped with its choice made is passed meanwhile.
  test('one stopped between the choice of a place and the taking of it passes nobody', async () => {
    const dir = scratch();
    const holder = reserver({ dir, capacityMb: 10, mb: 10, label: 'holder' });
    await holder.until('held');
    // Its clock is read twice: for the entry, then for the place, once it has seen who is there.
    const before = `const now = Date.now; let reads = 0; Date.now = () => { const at = now();
      if (++reads === 2) { require('node:fs').writeSync(1, 'chosen\\n'); process.kill(process.pid, 'SIGSTOP'); }
      return at; };`;
    const paused = reserver({ dir, capacityMb: 10, mb: 5, label: 'paused', before });
    await paused.until('chosen');
    const next = reserver({ dir, capacityMb: 10, mb: 10, label: 'next' });
    await next.until('waiting');
    paused.child.kill('SIGCONT');
    await paused.until('waiting');
    const { queue } = readLedger(dir, await tryLock());
    expect(queue.map((entry) => entry.label)).toEqual(['next', 'paused']);
    holder.child.kill('SIGKILL');
    await next.until('held');
    next.child.kill('SIGKILL');
    await paused.until('held');
  }, 40_000);

  // Ctrl-Z at the head of the queue: it asks for nothing, and everybody behind it waited for that.
  test.skipIf(process.platform !== 'linux')(
    'a waiter that is suspended is passed, and first again once it goes on',
    async () => {
      const dir = scratch();
      const lock = await tryLock();
      const holder = reserver({ dir, capacityMb: 10, mb: 10, label: 'holder' });
      await holder.until('held');
      // As it says that it waits: no lock is held there. Once, for it says so again to another holder.
      const before = `let stops = 1; console.log = (word) => { require('node:fs').writeSync(1, word + '\\n');
        if (word === 'waiting' && stops-- > 0) process.kill(process.pid, 'SIGSTOP'); };`;
      const head = reserver({ dir, capacityMb: 10, mb: 10, label: 'head', before });
      await head.until('waiting');
      // real-clock: it says so before it is stopped, and is one to wait for until the kernel has done it
      while (!isStopped(head.child.pid) && head.child.exitCode === null) await Bun.sleep(5);
      expect(isStopped(head.child.pid)).toBe(true);
      const next = reserver({ dir, capacityMb: 10, mb: 10, label: 'next' });
      await next.until('waiting');
      const heads: unknown[] = [];
      const taken = (_: unknown, first: { readonly label: string } | undefined) => {
        heads.push(first?.label);
        return { usedMb: 0, holds: [] };
      };
      const run = { dir, capacityMb: 10, unitMb: 1, units: 1, cwd: '/w', tryLock: lock };
      const short = { again: 'x heavy run -- true', taken, unreadableMb: 10 };
      (await reserve({ ...run, label: 'check', short })).release();
      // Nor does the short line stand back for it.
      expect([...new Set(heads)]).toEqual(['next']);
      holder.child.kill('SIGKILL');
      await next.until('held');
      const last = reserver({ dir, capacityMb: 10, mb: 10, label: 'last' });
      await last.until('waiting');
      head.child.kill('SIGCONT');
      // real-clock: it goes on when the kernel lets it, and reads the queue again then
      while (isStopped(head.child.pid) && head.child.exitCode === null) await Bun.sleep(5);
      next.child.kill('SIGKILL');
      await head.until('held');
      expect(readLedger(dir, lock).queue.map((one) => one.label)).toEqual(['last']);
    },
    30_000,
  );

  // Two lines share one gate, so a run may find it taken by the other's check: that is no answer.
  test('one attempt is an attempt, also when another check has the gate', async () => {
    const dir = scratch();
    const lock = await tryLock();
    prepareLedger(dir);
    const gate = await lockPath(join(dir, 'gate'), 'another check', lock);
    const asked = reserve({
      dir,
      capacityMb: 10,
      unitMb: 5,
      units: 1,
      label: 'once',
      cwd: '/w',
      tryLock: lock,
      maxWaitMs: 0,
      // Told once it has found the gate taken: the other check ends then.
      onWait: () => gate.release(),
    });
    (await asked).release();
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
