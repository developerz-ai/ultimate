import { describe, expect, spyOn, test } from 'bun:test';
import type { ExecResult, Runner } from './exec';
import { exec } from './exec';
import { procfsProcesses, psProcesses } from './process-listing';
import {
  guardStep,
  killTagged,
  killTrees,
  raceDeadline,
  STEP_TAG_ENV,
  taggedPids,
} from './verify-deadline';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A killed child is a zombie until its parent reaps it; give the reaper a moment. */
const goneSoon = async (pids: readonly number[]): Promise<boolean> => {
  for (let i = 0; i < 100; i += 1) {
    if (pids.every((pid) => !alive(pid))) return true;
    // real-clock: the kernel ends a killed process, and init reaps an orphan, on their own time
    await Bun.sleep(20);
  }
  return false;
};

/** A spawned child shows its parent's environment until it execs, so the tag appears shortly after. */
const taggedSoon = async (read: () => Promise<readonly number[]>): Promise<readonly number[]> => {
  let pids = await read();
  for (let i = 0; i < 100 && pids.length === 0; i += 1) {
    // real-clock: the child execs on its own time, after the spawn that named its pid returned
    await Bun.sleep(20);
    pids = await read();
  }
  return pids;
};

// Every child here sleeps 20 s, never 300: each test kills it within milliseconds, and one the tag
// scan missed under CI load used to outlive the test holding the runner's pipe, so the job hung to
// its timeout (31.40.0's release commit, cancelled). Twenty seconds bounds that leak.
describe('raceDeadline', () => {
  test('work that finishes in time is its own value', async () => {
    expect(await raceDeadline(Promise.resolve(7), 1_000)).toEqual({ timedOut: false, value: 7 });
  });

  test('work that does not is timedOut, and its later rejection is not unhandled', async () => {
    let fail: (reason: unknown) => void = () => undefined;
    const never = new Promise<number>((_resolve, reject) => {
      fail = reject;
    });
    expect(await raceDeadline(never, 10)).toEqual({ timedOut: true });
    fail(new TypeError('late'));
    // One macrotask: Bun reports a rejection nothing handles when the microtask queue drains, so
    // an unhandled one fails this test here — no clock needed.
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  test('a frozen performance.now cannot hold the verdict past the deadline', async () => {
    const previousNow = performance.now;
    const frozenAt = previousNow();
    performance.now = () => frozenAt;
    try {
      expect(performance.now()).toBe(frozenAt);
      // real-clock: the timer and the unfreezable clock still move; only the timestamp clock is
      // pinned. A verdict that used performance.now to measure elapsed time would never come.
      expect(await raceDeadline(new Promise(() => undefined), 10)).toEqual({ timedOut: true });
    } finally {
      performance.now = previousNow;
    }
  });

  test('an oversized initial deadline is clamped before arming the timer', async () => {
    const timer = spyOn(globalThis, 'setTimeout');
    try {
      expect(await raceDeadline(Promise.resolve('finished'), 2 ** 33)).toEqual({
        timedOut: false,
        value: 'finished',
      });
      expect(timer).toHaveBeenCalledTimes(1);
      expect(timer.mock.calls[0]?.[1]).toBe(2 ** 31 - 1);
    } finally {
      timer.mockRestore();
    }
  });

  test('an oversized wait credit is clamped to a finite timer, never an instant-fire spin', async () => {
    // A wait credit past setTimeout's 2^31-1 ceiling used to arm a timer that fired at once and
    // re-armed with the same oversized delay forever, with no verdict. Drive the first arm by hand,
    // then inspect the re-arm without depending on the scheduler or leaving a timer behind.
    const realSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    const handles: ReturnType<typeof setTimeout>[] = [];
    let fireFirst = () => {};
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      delay?: number,
    ) => {
      delays.push(delay ?? 0);
      const handle = realSetTimeout(fn, 2 ** 31 - 1);
      handles.push(handle);
      if (delays.length === 1)
        fireFirst = () => {
          clearTimeout(handle);
          fn();
        };
      return handle;
    }) as typeof setTimeout);
    try {
      let waited = 0;
      let finish = () => {};
      const work = new Promise<string>((resolve) => {
        finish = () => resolve('finished');
      });
      const verdict = raceDeadline(work, 500, () => waited);
      // The credit jumps only on the first re-arm, so `left` becomes past the setTimeout ceiling.
      waited = 2 ** 33;
      fireFirst();
      expect(delays).toHaveLength(2);
      expect(delays[0]).toBe(500);
      expect(delays.every((d) => d <= 2 ** 31 - 1)).toBe(true);
      expect(delays.slice(1)).toContain(2 ** 31 - 1);
      finish();
      expect(await verdict).toEqual({ timedOut: false, value: 'finished' });
    } finally {
      for (const handle of handles) clearTimeout(handle);
      timer.mockRestore();
    }
  });
});

describe('which processes carry a tag', () => {
  test('a NUL-separated environ, a tag among several, and a near miss', () => {
    const processes = [
      { pid: 10, environ: `PATH=/bin\0${STEP_TAG_ENV}=unit@a\0HOME=/h` },
      { pid: 11, environ: `${STEP_TAG_ENV}=live@z unit@a\0` },
      { pid: 12, environ: `${STEP_TAG_ENV}=unit@ab\0` },
      { pid: 13, environ: 'PATH=/bin\0' },
    ];
    expect(taggedPids(processes, 'unit@a')).toEqual([10, 11]);
  });

  test('a `ps -E` line: space-separated pairs after the command', () => {
    const processes = [
      { pid: 20, environ: `bun test a.test.ts PATH=/bin ${STEP_TAG_ENV}=live@z unit@a HOME=/h` },
      { pid: 21, environ: `sleep 30 ${STEP_TAG_ENV}=other@a HOME=/h` },
    ];
    expect(taggedPids(processes, 'unit@a')).toEqual([20]);
  });
});

describe('guardStep', () => {
  test('expire() kills the child AND the grandchild it left behind, and starts nothing after', async () => {
    const tag = `test@${crypto.randomUUID()}`;
    const guard = guardStep(exec, tag, {});
    // The shell backgrounds one sleeper and waits on another: two processes, one of which is
    // re-parented the moment the shell dies — the orphan a ppid walk would miss.
    const running = guard.runner(['sh', '-c', 'sleep 20 & echo $! ; echo $$ ; sleep 20'], {
      cwd: process.cwd(),
    });
    let listed: readonly number[] = [];
    for (let i = 0; i < 100 && listed.length < 3; i += 1) {
      // real-clock: the shell forks its two sleepers on its own time, after its own spawn returned
      await Bun.sleep(20);
      listed = await tagged(tag);
    }
    expect(listed.length).toBeGreaterThanOrEqual(3);
    const expiry = await guard.expire();
    expect(expiry.killed.length).toBeGreaterThanOrEqual(3);
    // Read before the kill, so each is still its own argv and not an empty zombie.
    const commands = expiry.killed.map((one) => one.command);
    expect(commands.filter((command) => command === 'sleep 20')).toHaveLength(2);
    expect(commands.some((command) => command.startsWith('sh -c sleep 20 &'))).toBe(true);
    // The call the step was waiting on, with what the child had printed before it died.
    expect(expiry.inFlight).toHaveLength(1);
    expect(expiry.inFlight[0]?.command[0]).toBe('sh');
    expect(expiry.inFlight[0]?.output?.split('\n')).toHaveLength(2);
    const result = await running;
    expect(result.ok).toBe(false);
    expect(await goneSoon(listed)).toBe(true);
    const after = await guard.runner(['sh', '-c', 'echo started'], { cwd: process.cwd() });
    expect(after.ok).toBe(false);
    expect(after.stdout).toBe('');
    expect(after.stderr).toContain('past its deadline');
  });

  test('a nested gate appends to the tag it inherited, so the outer kill still finds its children', async () => {
    const outer = `outer@${crypto.randomUUID()}`;
    const inner = `inner@${crypto.randomUUID()}`;
    const guard = guardStep(exec, inner, { [STEP_TAG_ENV]: outer });
    let spawned: (pid: number) => void = () => undefined;
    const pid = new Promise<number>((resolve) => {
      spawned = resolve;
    });
    const running = guard.runner(['sleep', '20'], { cwd: process.cwd(), onSpawn: spawned });
    const child = await pid;
    expect(await taggedSoon(() => tagged(outer))).toEqual([child]);
    // Its parent read before the kill: the one fact that ties a killed worker to its own run. And
    // the caller hears the first signal coming once, AFTER the listing (a crash printed while the
    // table was read is not the kill's), while the child still lives.
    const order: string[] = [];
    const list = async () => {
      const table = (await procfsProcesses(STEP_TAG_ENV)) ?? (await psProcesses());
      order.push('listed');
      return table;
    };
    const killed = await killTagged(outer, list, undefined, () => {
      order.push(alive(child) ? 'signalling a live child' : 'signalling a dead one');
    });
    expect(killed).toEqual([{ pid: child, command: 'sleep 20', parent: process.pid }]);
    expect(order.slice(0, 2)).toEqual(['listed', 'signalling a live child']);
    expect(order.filter((step) => step.startsWith('signalling'))).toHaveLength(1);
    expect((await running).ok).toBe(false);
  });
});

describe('where there is no procfs', () => {
  test('ps lists the tagged child with its environment, and the kill works off that list', async () => {
    const tag = `ps@${crypto.randomUUID()}`;
    const guard = guardStep(exec, tag, {});
    let spawned: (pid: number) => void = () => undefined;
    const pid = new Promise<number>((resolve) => {
      spawned = resolve;
    });
    const running = guard.runner(['sleep', '20'], { cwd: process.cwd(), onSpawn: spawned });
    const found = [await pid];
    expect(await taggedSoon(async () => taggedPids(await psProcesses(), tag))).toEqual(found);
    // The parent rides in the same listing — no `ps` per pid between it and the signal.
    expect(await killTagged(tag, psProcesses)).toEqual([
      { pid: found[0] as number, command: 'sleep 20', parent: process.pid },
    ]);
    expect((await running).ok).toBe(false);
    expect(await goneSoon(found)).toBe(true);
  });

  test.skipIf(process.platform !== 'linux')(
    'a tagged child’s argv is read per argument and cut of credentials',
    async () => {
      const tag = `argv@${crypto.randomUUID()}`;
      const guard = guardStep(exec, tag, {});
      let spawned: (pid: number) => void = () => undefined;
      const pid = new Promise<number>((resolve) => {
        spawned = resolve;
      });
      // `sh` carries the extra arguments as its `$@`; the `; :` keeps it from exec-ing `sleep`.
      const running = guard.runner(['sh', '-c', 'sleep 20; :', 'sh', '--password', 'two words'], {
        cwd: process.cwd(),
        onSpawn: spawned,
      });
      const shell = await pid;
      // The shell and the `sleep` it forked both carry the tag.
      await taggedSoon(async () => taggedPids(await psProcesses(), tag));
      const killed = (await killTagged(tag, psProcesses)).find((one) => one.pid === shell);
      expect(killed?.command).toBe('sh -c sleep 20; : sh --password [redacted]');
      await running;
    },
  );

  test('a ps that outlives its timeout is KILLED, and its partial listing is never an answer', async () => {
    // Ignores SIGTERM and has already printed one tagged-looking line: a timeout that only sent
    // SIGTERM waited out the sleep, and a listing cut short read as "nothing left to kill".
    const stubborn = ['sh', '-c', 'trap "" TERM; echo "4242 X_TAG=1"; exec sleep 30'];
    const started = performance.now();
    expect(await psProcesses(stubborn, 200)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test('a process table that cannot be read kills nothing and does not throw', async () => {
    let signalled = false;
    const none = await killTagged(
      'nothing@carries-this',
      async () => [],
      undefined,
      () => {
        signalled = true;
      },
    );
    expect(none).toEqual([]);
    expect(signalled).toBe(false);
  });
});

/** The live processes carrying `tag`, read the way `killTagged` reads them on this platform. */
async function tagged(tag: string): Promise<readonly number[]> {
  const pids: number[] = [];
  for await (const entry of new Bun.Glob('[0-9]*').scan({ cwd: '/proc', onlyFiles: false })) {
    const environ = await Bun.file(`/proc/${entry}/environ`)
      .text()
      .catch(() => '');
    if (taggedPids([{ pid: Number(entry), environ }], tag).length > 0) pids.push(Number(entry));
  }
  return pids;
}

/**
 * A runner that reports a pid at spawn and settles only when `finish` is called — the shape the
 * Windows path needs, run on any host.
 */
function pendingRunner(pids: readonly number[]): {
  readonly runner: Runner;
  readonly finish: (index: number, durationMs?: number) => void;
} {
  const settle: ((result: ExecResult) => void)[] = [];
  let next = 0;
  return {
    runner: (command, options) => {
      const pid = pids[next] ?? 0;
      next += 1;
      options.onSpawn?.(pid);
      return new Promise<ExecResult>((resolve) => {
        settle.push(resolve);
      }).then((result) => ({ ...result, command }));
    },
    finish: (index, durationMs = 0) =>
      settle[index]?.({ command: [], code: 1, ok: false, stdout: '', stderr: '', durationMs }),
  };
}

describe('what a guard knows of its progress', () => {
  test("expire() counts the runs that finished, the slowest of them, and each in-flight run's age", async () => {
    const { runner, finish } = pendingRunner([process.pid + 1, process.pid + 2, process.pid + 3]);
    const guard = guardStep(
      runner,
      'unit@progress',
      {},
      { platform: 'win32', killTree: async () => true },
    );
    const done = [
      guard.runner(['bun', 'test', 'a.test.ts'], { cwd: '.' }),
      guard.runner(['bun', 'test', 'b.test.ts'], { cwd: '.' }),
    ];
    finish(0, 1_500);
    finish(1, 4_000);
    await Promise.all(done);
    // The guard ages a run off `performance.now()`: moved by hand, so the age is exact.
    let now = 10_000;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const running = guard.runner(['bun', 'test', 'c.test.ts'], { cwd: '.' });
      now += 250;
      const settling = guard.expire();
      finish(2, 0);
      const expiry = await settling;
      await running;
      expect(expiry.finished).toEqual({ runs: 2, slowestMs: 4_000 });
      expect(expiry.inFlight).toHaveLength(1);
      expect(expiry.inFlight[0]?.runningMs).toBe(250);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('what a guard keeps of a run that failed before the deadline', () => {
  test('what each red run printed, and nothing of a green one or of one that settled after', async () => {
    const green: ExecResult = {
      command: [],
      code: 0,
      ok: true,
      stdout: '(pass) adds',
      stderr: '',
      durationMs: 1,
    };
    const red: ExecResult = { ...green, code: 1, ok: false, stdout: '(fail) adds [1ms]' };
    // A red run already under way when the deadline passes, settled by the kill itself: what it
    // printed then is the stop's doing, never a failure from before it.
    let late: (result: ExecResult) => void = () => undefined;
    const runner: Runner = async (command, options) => {
      if (command[2] === 'late.test.ts') {
        options.onSpawn?.(process.pid + 1);
        return new Promise<ExecResult>((resolve) => {
          late = resolve;
        });
      }
      return command[2] === 'red.test.ts' ? red : green;
    };
    const guard = guardStep(
      runner,
      'unit@failed',
      {},
      {
        platform: 'win32',
        killTree: async () => {
          late({ ...red, stdout: '(fail) late [9ms]' });
          return true;
        },
      },
    );
    await guard.runner(['bun', 'test', 'red.test.ts'], { cwd: '.' });
    await guard.runner(['bun', 'test', 'green.test.ts'], { cwd: '.' });
    const running = guard.runner(['bun', 'test', 'late.test.ts'], { cwd: '.' });
    const expiry = await guard.expire();
    expect((await running).stdout).toBe('(fail) late [9ms]');
    const kept = { count: 1, lines: ['(fail) adds [1ms]'], files: [], output: '(fail) adds [1ms]' };
    expect(expiry.failed).toEqual(kept);
    // The late run's output is still the step's — as what the stop found in flight.
    expect(expiry.inFlight[0]?.output).toBe('(fail) late [9ms]');
    // Past the deadline nothing starts, so nothing more is kept either.
    await guard.runner(['bun', 'test', 'red.test.ts'], { cwd: '.' });
    expect((await guard.expire()).failed).toEqual(kept);
  });
});

describe('on Windows, the pids recorded at spawn', () => {
  test('expire() tree-kills every child still running, by the pid it reported at spawn', async () => {
    // Never a literal pid: one that equals this process's own would be skipped as self.
    const [a, b] = [process.pid + 1, process.pid + 2];
    const trees: number[] = [];
    const { runner, finish } = pendingRunner([a, b]);
    const seen: number[] = [];
    const guard = guardStep(
      runner,
      'unit@w',
      {},
      {
        platform: 'win32',
        killTree: async (pid) => {
          trees.push(pid);
          finish(pid === a ? 0 : 1);
          return true;
        },
      },
    );
    const first = guard.runner(['bun', 'test', 'a.test.ts'], {
      cwd: '.',
      onSpawn: (pid) => seen.push(pid),
    });
    const second = guard.runner(['bun', 'test', 'b.test.ts'], { cwd: '.' });
    const expiry = await guard.expire();
    expect(trees).toEqual([a, b]);
    expect(expiry.killed).toEqual([
      { pid: a, command: 'bun test a.test.ts' },
      { pid: b, command: 'bun test b.test.ts' },
    ]);
    expect(expiry.inFlight.map((run) => run.command[2])).toEqual(['a.test.ts', 'b.test.ts']);
    // The caller's own observer still hears the pid the guard recorded.
    expect(seen).toEqual([a]);
    await Promise.all([first, second]);
  });

  test('a child whose run already settled is not killed — its pid may be someone else’s now', async () => {
    const trees: number[] = [];
    const { runner, finish } = pendingRunner([4300]);
    const guard = guardStep(
      runner,
      'unit@w2',
      {},
      {
        platform: 'win32',
        killTree: async (pid) => {
          trees.push(pid);
          return true;
        },
      },
    );
    const run = guard.runner(['bun', 'x'], { cwd: '.' });
    finish(0);
    await run;
    expect((await guard.expire()).killed).toEqual([]);
    expect(trees).toEqual([]);
  });

  test('a killed argv is cut of credentials per argument before it is joined', async () => {
    const live = process.pid + 3;
    const spawned = new Map<number, readonly string[]>([
      [live, ['bun', 'seed.ts', '--token', 'several secret words']],
    ]);
    expect(await killTrees(spawned, async () => true)).toEqual([
      { pid: live, command: 'bun seed.ts --token [redacted]' },
    ]);
  });

  test('a tree the kill could not end is not reported killed; this process never is', async () => {
    // Derived from this process's pid, never literals: on a CI runner the test process itself got
    // pid 4500 once, so the fixture's "child" WAS self and was rightly skipped — a red run no code
    // change caused (#662, gate unit-1).
    const gone = process.pid + 1;
    const live = process.pid + 2;
    const spawned = new Map<number, readonly string[]>([
      [process.pid, ['self']],
      [gone, ['gone']],
      [live, ['bun', 'test']],
    ]);
    expect(await killTrees(spawned, async (pid) => pid !== gone)).toEqual([
      { pid: live, command: 'bun test' },
    ]);
  });
});
