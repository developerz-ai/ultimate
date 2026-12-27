// The two lines of the ledger against each other, on the kernel's own locks: which one waits for which,
// what an older version at work changes, and what a short run may not do.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
// why: temp ledgers and raw locked descriptors; Bun ships neither primitive.
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { HeavyChild, HeavyRequest } from './heavy';
import { heavyState, leaseWorkers, withHeavy } from './heavy';
import { machineUpMs } from './heavy-age';
import { CI_RUNNER_ENV } from './heavy-env';
import { liveEntries, prepareLedger } from './heavy-files';
import { flockBinding } from './heavy-flock';
import type { LedgerLine } from './heavy-ledger';
import { readLedger, unitsThatFit } from './heavy-ledger';
import {
  ledgerLines,
  MAIN_LINE_FLOOR_MB,
  mainLineCommand,
  SHORT_LINE_MB,
  SHORT_PLACE_MB,
  SHORT_PLACES,
} from './heavy-short';
import { runnableFix } from './output-findings';

// flock(2) does not exist on Windows, where admission is off (`heavy-flock.ts`).
const NO_FLOCK = process.platform === 'win32';
const HEAVY = join(import.meta.dir, 'heavy.ts');
const CAPACITY_MB = 12 * 1024;
const MAIN_MB = CAPACITY_MB - SHORT_LINE_MB;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

function ledger(memory = `${String(CAPACITY_MB)}m`) {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-short-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, env: { ULTIMATE_HEAVY_DIR: dir, ULTIMATE_HEAVY_MEMORY: memory } };
}

const AGAIN = 'x heavy run -- true';
/** For `join_`, which asks the short line for the run's `unitMb`. */
const SHORT = { again: AGAIN };

/** Joins a line and stays in its reservation until `leave`. */
function join_(
  env: HeavyRequest['env'],
  label: string,
  unitMb: number,
  { again, ...more }: Partial<HeavyRequest> & { readonly again?: string } = {},
) {
  const left = Promise.withResolvers<void>();
  const started = Promise.withResolvers<HeavyChild>();
  const seen = { started: false };
  const short = again === undefined ? {} : { short: { again, mb: unitMb } };
  const done = withHeavy({ label, cwd: '/w', env, unitMb, ...short, ...more }, async (child) => {
    seen.started = true;
    started.resolve(child);
    await left.promise;
  });
  done.catch(started.reject);
  cleanups.push(left.resolve);
  return {
    seen,
    started: started.promise,
    leave: async () => {
      left.resolve();
      await done;
    },
  };
}

const lock = async () => {
  const binding = await flockBinding();
  if (!binding.ok) expect.unreachable(binding.reason);
  return binding.tryLock;
};

/** Until `count` wait in one line of `dir`. */
async function waiting(dir: string, count: number, line: LedgerLine = 'main'): Promise<void> {
  const tryLock = await lock();
  // real-clock: a ticket is another promise's file, and a poll that never sleeps starves its writer
  while (readLedger(dir, tryLock, line).queue.length !== count) await Bun.sleep(5);
}

describe('the slice', () => {
  test('comes out of the capacity, and the main line keeps its widest ordinary run', () => {
    // 8 cores, 31 GB, no cgroup cap: half of what the kernel reports.
    expect(ledgerLines(16_045)).toEqual({ capacityMb: 13_549, short: { capacityMb: 2496 } });
    const least = MAIN_LINE_FLOOR_MB + SHORT_LINE_MB;
    expect(ledgerLines(least).capacityMb).toBe(MAIN_LINE_FLOOR_MB);
    // Too small for a slice: one line with all of it, as before there were two.
    expect(ledgerLines(least - 1)).toEqual({ capacityMb: least - 1 });
  });

  test('the line without --short is one a shell reads back', () => {
    expect(mainLineCommand(['--mb', '900'], ['sh', '-c', "echo 'a b'"])).toBe(
      "x heavy run --mb 900 -- sh -c 'echo '\\''a b'\\'''",
    );
    const line = mainLineCommand([], ['printf', "it's\n\ttwo\\lines"]);
    expect(line).not.toContain('\n');
    const typed = line.replace('x heavy run -- ', '');
    // Whichever shell the reader has: dash knows no `$'…'`.
    for (const shell of ['sh', 'bash']) {
      const pasted = Bun.spawnSync([shell, '-c', typed], { timeout: 10_000 });
      expect(pasted.stdout.toString(), shell).toBe("it's\n\ttwo\\lines");
    }
    const hostile = '100%s\n$(id) `id` "$HOME" \\n é\u0085';
    const again = mainLineCommand([], ['printf', '%s', hostile]).replace('x heavy run -- ', '');
    const read = Bun.spawnSync(['sh', '-c', again], { timeout: 10_000 });
    expect(read.stdout.toString()).toBe(hostile);
  });

  test('and so is one whose words end in line breaks, which `$(…)` alone would drop', () => {
    for (const word of ['value\n', 'a\nb\n\n', '\n', "it's 100%\n"]) {
      const line = mainLineCommand(['--label', word], ['printf', '%s|', word, 'end']);
      expect(line).not.toContain('\n');
      // As its reader has it: the runner in the place of `x`, wherever in the line that stands.
      const typed = runnableFix(line, 'printf "%s|"');
      for (const shell of ['sh', 'bash']) {
        const pasted = Bun.spawnSync([shell, '-c', typed], { timeout: 10_000 });
        expect(pasted.stdout.toString(), shell).toBe(
          `${['heavy', 'run', '--label', word, '--', 'printf', '%s|', word, 'end'].join('|')}|`,
        );
      }
    }
  });
});

describe.skipIf(NO_FLOCK)('the two lines', () => {
  test('a short run starts while the head of the main line waits for memory', async () => {
    const { dir, env } = ledger();
    const gate = join_(env, 'gate', MAIN_MB - 1000);
    await gate.started;
    const head = join_(env, 'head', 2000);
    await waiting(dir, 1);
    const short = join_(env, 'check', SHORT_PLACE_MB, SHORT);
    expect((await short.started).short).toStartWith(join(dir, 'holds'));
    expect(head.seen.started).toBe(false);
    await Promise.all([short.leave(), gate.leave()]);
    await head.started;
    await head.leave();
  });

  test('a constant stream of short runs does not delay that head', async () => {
    const { dir, env } = ledger();
    const gate = join_(env, 'gate', MAIN_MB);
    await gate.started;
    const head = join_(env, 'head', MAIN_MB);
    await waiting(dir, 1);
    // Every place is taken and stays taken, with more behind it: nothing here ever leaves.
    const stream = Array.from({ length: SHORT_PLACES + 2 }, (_, at) =>
      join_(env, `check ${String(at)}`, SHORT_PLACE_MB, SHORT),
    );
    await Promise.all(stream.slice(0, SHORT_PLACES).map((one) => one.started));
    await waiting(dir, 2, 'short');
    await gate.leave();
    // All of its share, at once, beside a short line that is full.
    await head.started;
    expect(stream.map((one) => one.seen.started)).toEqual([true, true, true, false, false]);
    await Promise.all([head, ...stream].map((one) => one.leave()));
  });

  test('a run too big for the main share starts when no short run is left, and names them', async () => {
    const { env } = ledger();
    const shorts = Array.from({ length: SHORT_PLACES }, () =>
      join_(env, 'check', SHORT_PLACE_MB, SHORT),
    );
    await Promise.all(shorts.map((one) => one.started));
    const once = () => join_(env, 'big', CAPACITY_MB, { maxWaitMs: 0 });
    for (const short of shorts) {
      await expect(once().started).rejects.toMatchObject({
        code: 'X_HEAVY_WAIT_EXPIRED',
        cause: expect.stringContaining('held by check'),
      });
      await short.leave();
    }
    const alone = once();
    await alone.started;
    await alone.leave();
  });

  test('a stream of short runs does not keep that run out, and a gate before it delays none', async () => {
    const { dir, env } = ledger();
    const gate = join_(env, 'gate', 100);
    await gate.started;
    // By one MB: a place is free beside it, and a stream in that place would do.
    const big = join_(env, 'big', MAIN_MB + 1);
    await waiting(dir, 1);
    // It waits for the gate, for however long that takes: no reason to hold a check back.
    const running = join_(env, 'running', SHORT_PLACE_MB, SHORT);
    await running.started;
    await gate.leave();
    const next = join_(env, 'next', SHORT_PLACE_MB, SHORT);
    await waiting(dir, 1, 'short');
    // real-clock: several polls of both heads, with two places free
    await Bun.sleep(300);
    expect([big.seen.started, next.seen.started]).toEqual([false, false]);
    await running.leave();
    await big.started;
    // It is in: what it leaves of the capacity is the short line's again.
    await next.started;
    await Promise.all([next.leave(), big.leave()]);
  });

  test('a batch that narrows to the main share is not too big for it, and has all of it', async () => {
    const { env } = ledger();
    const short = join_(env, 'check', SHORT_LINE_MB, SHORT);
    await short.started;
    // As wide as it was asked for or not at all: beside a full short line, that is the share.
    const wide = join_(env, 'batch', 1000, { units: 100, maxWaitMs: 0 });
    await wide.started;
    await Promise.all([wide.leave(), short.leave()]);
  });

  test('neither line takes from the other’s share', async () => {
    const { dir, env } = ledger();
    const gate = join_(env, 'gate', MAIN_MB - 100);
    await gate.started;
    // The capacity has room for it; the main line's share has not.
    const next = join_(env, 'next', 101);
    await waiting(dir, 1);
    expect(next.seen.started).toBe(false);
    await gate.leave();
    await next.started;
    // The main line is all but empty, and a fourth short run still waits for a place.
    const shorts = Array.from({ length: SHORT_PLACES }, () => join_(env, 'check', 1, SHORT));
    await Promise.all(shorts.map((one) => one.started));
    const fourth = join_(env, 'fourth', 1, SHORT);
    await waiting(dir, 1, 'short');
    expect(fourth.seen.started).toBe(false);
    await Promise.all([next, ...shorts].map((one) => one.leave()));
    await fourth.started;
    await fourth.leave();
  });

  test('a short run is not held by the CPU, a main one is', async () => {
    const { env } = ledger();
    // The gate is off inside a test run, so a process that is in none answers.
    const source = `
      import { heavyState, reservationFor } from ${JSON.stringify(HEAVY)};
      const state = await heavyState(Bun.env);
      const request = { label: 'l', cwd: '/w', env: Bun.env, unitMb: 832 };
      const judged = (more) => reservationFor({ ...request, ...more }, state).cpu !== undefined;
      console.log(JSON.stringify([judged({}), judged({ short: { again: 'x', mb: 832 } })]));`;
    const child = Bun.spawnSync(['bun', '-e', source], {
      env: {
        ...Bun.env,
        ...env,
        NODE_ENV: 'production',
        ULTIMATE_HEAVY_HOLD: '',
        ...Object.fromEntries(CI_RUNNER_ENV.map((name) => [name, ''])),
      },
      timeout: 20_000,
    });
    expect(child.stdout.toString().trim()).toBe('[true,false]');
  }, 30_000);

  test('a machine too small for a slice has one line, and no limit in it', async () => {
    const { dir, env } = ledger('4g');
    // What it asks for there is its `unitMb`, and not the place of a line that is not there.
    const more = { short: { again: AGAIN, mb: SHORT_PLACE_MB } };
    const short = join_(env, 'check', 3000, more);
    expect((await short.started).short).toBeUndefined();
    const { holds } = readLedger(dir, await lock());
    expect(holds.map((one) => [one.label, one.mb])).toEqual([['check', 3000]]);
    await short.leave();
  });

  // Its capacity is said by its environment, or by a cgroup of its own: another one's short runs are
  // on the same ledger, and no share of what it gives out is theirs.
  test('an invocation that has one line counts the short runs of one that has two', async () => {
    const { dir, env } = ledger();
    const small = { ...env, ULTIMATE_HEAVY_MEMORY: '8000m' };
    const short = join_(env, 'check', SHORT_LINE_MB, SHORT);
    await short.started;
    await expect(join_(small, 'all of it', 8000, { maxWaitMs: 0 }).started).rejects.toMatchObject({
      code: 'X_HEAVY_WAIT_EXPIRED',
      cause: expect.stringContaining('held by check'),
    });
    const beside = join_(small, 'beside', 8000 - SHORT_LINE_MB, { maxWaitMs: 0 });
    await beside.started;
    const head = join_(small, 'one more', 1);
    await waiting(dir, 1);
    expect(head.seen.started).toBe(false);
    await short.leave();
    await head.started;
    await Promise.all([beside.leave(), head.leave()]);
  });

  test('a short run whose process dies before its command starts leaves its place', async () => {
    const { dir, env } = ledger();
    const source = `
      import { withHeavy } from ${JSON.stringify(HEAVY)};
      await withHeavy(
        { label: 'dies', cwd: '/w', env: Bun.env, unitMb: 1, short: { again: 'x', mb: ${String(SHORT_LINE_MB)} } },
        async (child) => { console.log(child.short); process.kill(process.pid, 'SIGKILL'); await Bun.sleep(60_000); },
      );`;
    const child = Bun.spawn(['bun', '-e', source], {
      // Nothing else of this process's own: inside a reservation, or on a CI runner, it would hold no place.
      env: { PATH: Bun.env['PATH'] ?? '', HOME: Bun.env['HOME'] ?? '', ...env },
      stdout: 'pipe',
      stderr: 'inherit',
      timeout: 20_000,
    });
    const hold = (await new Response(child.stdout).text()).trim();
    await child.exited;
    // It held the whole line, and its file is still there to be judged.
    expect(readdirSync(join(dir, 'holds'))).toEqual([hold.split('/').at(-1) as string]);
    const next = join_(env, 'next', SHORT_LINE_MB, SHORT);
    await next.started;
    await next.leave();
  }, 30_000);
});

describe.skipIf(NO_FLOCK)('a version without a short line, on the same ledger', () => {
  /** A main-line file as 33.x and older write it, held for as long as the test wants. */
  async function older(dir: string, sub: 'holds' | 'queue', name: string, mb: number) {
    prepareLedger(dir);
    const fd = openSync(join(dir, sub, name), 'wx');
    expect((await lock())(fd)).toBe(true);
    writeSync(
      fd,
      `{"pid":${String(process.pid)},"label":"older","cwd":"/w","at":1798223482227,"mb":${String(mb)}}`,
    );
    return () => closeSync(fd);
  }

  test('what it holds past the main share is not given to a short run', async () => {
    const { dir, env } = ledger();
    // It knows one line, so it may fill the capacity.
    const leave = await older(dir, 'holds', '7-a', CAPACITY_MB - SHORT_PLACE_MB);
    const first = join_(env, 'fits', SHORT_PLACE_MB, SHORT);
    await first.started;
    const second = join_(env, 'waits', SHORT_PLACE_MB, SHORT);
    await waiting(dir, 1, 'short');
    expect(second.seen.started).toBe(false);
    leave();
    await second.started;
    await Promise.all([first.leave(), second.leave()]);
  });

  /** Its admission, as 33.x computes it: every live file in `holds/` against the whole capacity. */
  async function olderFits(dir: string, mb: number): Promise<boolean> {
    const holds = liveEntries(join(dir, 'holds'), await lock(), false, CAPACITY_MB);
    const usedMb = holds.reduce((sum, one) => sum + one.entry.mb, 0);
    const run = { capacityMb: CAPACITY_MB, unitMb: mb, units: 1, minUnits: 1 };
    return unitsThatFit({ ...run, usedMb }) === 1;
  }

  test('it counts a short run, and this version’s main line does not', async () => {
    const { dir, env } = ledger();
    const short = join_(env, 'check', SHORT_LINE_MB, SHORT);
    await short.started;
    // 33.x took all of the capacity here, beside a run it could not see.
    expect(await olderFits(dir, CAPACITY_MB)).toBe(false);
    expect(await olderFits(dir, MAIN_MB)).toBe(true);
    const main = join_(env, 'main', MAIN_MB);
    await main.started;
    expect(await olderFits(dir, 1)).toBe(false);
    expect(readLedger(dir, await lock()).holds.map((one) => one.label)).toEqual(['main']);
    expect(readLedger(dir, await lock(), 'short').holds.map((one) => one.label)).toEqual(['check']);
    await Promise.all([short.leave(), main.leave()]);
    expect(await olderFits(dir, CAPACITY_MB)).toBe(true);
  });

  test('its place in the main line stands', async () => {
    const { dir, env } = ledger();
    const leaveHold = await older(dir, 'holds', '7-a', MAIN_MB);
    const leaveQueue = await older(dir, 'queue', '001798223482227-7-b', 100);
    const next = join_(env, 'next', 100);
    await waiting(dir, 2);
    leaveHold();
    // Memory is free, and the older run is first.
    const tryLock = await lock();
    expect(readLedger(dir, tryLock).queue.map((one) => one.label)).toEqual(['older', 'next']);
    expect(next.seen.started).toBe(false);
    // Its share has room for that one, so no short run stands back for it.
    const beside = join_(env, 'beside', SHORT_PLACE_MB, { ...SHORT, maxWaitMs: 0 });
    await beside.started;
    await beside.leave();
    leaveQueue();
    await next.started;
    const short = join_(env, 'check', SHORT_PLACE_MB, SHORT);
    await short.started;
    // The files it reads: the five fields it knows under names of the shape it knows, and what it
    // drops: how long the machine had run, where the system says so, and one more on the short run's.
    const holds = readdirSync(join(dir, 'holds'));
    expect(holds).toHaveLength(2);
    for (const name of holds) expect(name).toMatch(/^\d+-[0-9a-f-]{36}$/);
    const fields = holds.map((name) =>
      Object.keys(JSON.parse(readFileSync(join(dir, 'holds', name), 'utf8')))
        .sort()
        .join(' '),
    );
    const up = machineUpMs() === undefined ? '' : ' up';
    expect(fields.sort()).toEqual([`again at cwd label mb pid${up}`, `at cwd label mb pid${up}`]);
    expect(readdirSync(join(dir, 'queue'))).toEqual([]);
    await Promise.all([short.leave(), next.leave()]);
  });
});

describe.skipIf(NO_FLOCK)('a wall clock that jumps', () => {
  test('set back an hour, it lets nobody pass who waits already, in either line', async () => {
    const { dir, env } = ledger();
    const clock = spyOn(Date, 'now').mockReturnValue(1_798_223_482_227);
    cleanups.push(() => clock.mockRestore());
    for (const [line, mb, more] of [
      ['main', MAIN_MB, {}],
      ['short', SHORT_LINE_MB, SHORT],
    ] as const) {
      const holder = join_(env, 'holder', mb, more);
      await holder.started;
      const first = join_(env, 'first', mb, more);
      await waiting(dir, 1, line);
      clock.mockReturnValue(1_798_223_482_227 - 3_600_000);
      const second = join_(env, 'second', mb, more);
      await waiting(dir, 2, line);
      expect(readLedger(dir, await lock(), line).queue.map((one) => one.label)).toEqual([
        'first',
        'second',
      ]);
      await holder.leave();
      await first.started;
      expect(second.seen.started).toBe(false);
      await first.leave();
      await second.started;
      await second.leave();
      clock.mockReturnValue(1_798_223_482_227);
    }
  });
});

describe.skipIf(NO_FLOCK)('inside a short run', () => {
  test('a main-line reservation is refused at once, with the line that starts it there', async () => {
    const { dir, env } = ledger();
    const short = join_(env, 'bun run typecheck', SHORT_PLACE_MB, SHORT);
    const inside = { ...env, ...(await short.started).env };
    const request = { label: 'typecheck', cwd: '/w', env: inside, unitMb: 100 };
    const refused = await withHeavy(request, async () => 'ran').catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'X_HEAVY_NOT_SHORT', fix: AGAIN });
    expect((refused as { cause: string }).cause).toContain('"typecheck" inside it reserves 100 MB');
    const lease = await leaseWorkers(2, { ...request, baseMb: 50 }).catch(
      (error: unknown) => error,
    );
    expect((lease as { cause: string }).cause).toContain('reserves 250 MB');
    // Nothing queued for it, and it was the only thing in the main line's directories.
    expect(readdirSync(join(dir, 'queue'))).toEqual([]);
    await short.leave();
    // The variable outlives the run in whatever it left behind; the refusal does not.
    expect((await heavyState(inside)).on).toBe(true);
  });

  test('another --short is refused: two of them would each count on the one place', async () => {
    const { env } = ledger();
    const outer = join_(env, 'outer', SHORT_PLACE_MB, SHORT);
    const inside = { ...env, ...(await outer.started).env };
    const both = [1, 2].map(() => join_(inside, 'inner', SHORT_PLACE_MB, SHORT));
    for (const inner of both) {
      const refused = await inner.started.catch((error: unknown) => error);
      expect(refused).toMatchObject({ code: 'X_HEAVY_NOT_SHORT', fix: AGAIN });
      expect((refused as { cause: string }).cause).toContain(
        `"inner" inside it asks for ${String(SHORT_PLACE_MB)} MB of its own`,
      );
    }
    await outer.leave();
  });

  test('inside a main run, where the fix puts it, that --short is an ordinary run', async () => {
    const { env } = ledger();
    const outer = join_(env, 'outer', SHORT_LINE_MB);
    const inside = { ...env, ...(await outer.started).env };
    const inner = join_(inside, 'inner', SHORT_LINE_MB, SHORT);
    expect((await inner.started).short).toBeUndefined();
    await Promise.all([inner.leave(), outer.leave()]);
  });

  test('asking for more than the whole line is refused, never queued', async () => {
    const { env } = ledger();
    const asked = join_(env, 'tsc -b', SHORT_LINE_MB + 1, SHORT);
    await expect(asked.started).rejects.toMatchObject({ code: 'X_HEAVY_NOT_SHORT', fix: AGAIN });
  });
});
