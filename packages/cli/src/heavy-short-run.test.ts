// The limit of a short run, on real processes: what it ends, what a killed wrapper leaves, and that no
// wall clock moves it. Every process here is asked for by the pid it printed.
// slow: real processes that ignore the stop are given their whole time before they are ended, in each kind of group.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
// why: a temp ledger and the descriptor a command prints into; Bun ships neither primitive.
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { withHeavy } from './heavy';
import { CI_RUNNER_ENV, HEAVY_HOLD_ENV } from './heavy-env';
import { isProcessRunning as hasPid } from './heavy-holders';
import { SHORT_LINE_MB } from './heavy-short';
import { runShort } from './heavy-short-run';
import { INTERRUPT_GRACE_MS } from './local-cli-handoff';

// flock(2) does not exist on Windows, where admission is off (`heavy-flock.ts`).
const NO_FLOCK = process.platform === 'win32';
const RUN = join(import.meta.dir, 'heavy-short-run.ts');
const WATCH = join(import.meta.dir, 'heavy-short-watch.ts');
const HEAVY = join(import.meta.dir, 'heavy.ts');

/** An exited child can still have a PID until its new parent reaps it. */
function isProcessRunning(pid: number): boolean {
  if (!hasPid(pid)) return false;
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2));
  } catch {
    // No procfs, or the process disappeared between the signal probe and the read.
    return hasPid(pid);
  }
}

const dirs: string[] = [];
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) if (isProcessRunning(pid)) process.kill(pid, 'SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-short-run-'));
  dirs.push(dir);
  return { dir, env: { ULTIMATE_HEAVY_DIR: dir, ULTIMATE_HEAVY_MEMORY: '12g' } };
}

const requestIn = (env: Record<string, string>) => ({
  label: 'check',
  cwd: '/w',
  env,
  unitMb: SHORT_LINE_MB,
  short: { again: 'x heavy run -- true', mb: SHORT_LINE_MB },
});

/**
 * A command leads a group of its own, or stays in the one of the terminal it was started from. Told, so
 * that both are tried wherever this file runs; `hasTerminal` has a test of its own.
 */
const WHERE = [
  { where: 'in a group of its own', terminal: false },
  { where: 'in the group of its terminal', terminal: true },
];

/** `script` as a short run that has the whole line, and the words it printed. */
async function shell(
  env: Record<string, string>,
  script: string,
  limitMs: number,
  terminal = false,
) {
  const out = join(env['ULTIMATE_HEAVY_DIR'] as string, 'out');
  const fd = openSync(out, 'w');
  try {
    const result = await withHeavy(requestIn(env), (child) =>
      runShort({
        command: ['sh', '-c', script],
        env: { ...Bun.env, ...child.env },
        cwd: '/',
        stdio: ['inherit', fd, 'inherit', ...child.fds],
        hold: child.short as string,
        limitMs,
        terminal,
      }),
    );
    const printed = readFileSync(out, 'utf8').trim().split(/\s+/);
    pids.push(...printed.map(Number).filter((pid) => pid > 1));
    return { ...result, printed };
  } finally {
    closeSync(fd);
  }
}

const holdsIn = (dir: string): string[] => readdirSync(join(dir, 'holds'));

/** Until none of them runs. The test's own deadline is the bound. */
async function gone(all: readonly number[]): Promise<void> {
  // real-clock: processes die on the kernel's time
  while (all.some(isProcessRunning)) await Bun.sleep(20);
}

describe.skipIf(NO_FLOCK)('a short run', () => {
  test('under the limit it passes its exit code through', async () => {
    const { dir, env } = ledger();
    expect(await shell(env, 'echo 0; exit 7', 60_000)).toMatchObject({ code: 7, stopped: false });
    expect(holdsIn(dir)).toEqual([]);
  }, 30_000);

  test.each(WHERE)(
    'at the limit all of it is stopped $where, and its place is free',
    async (at) => {
      const { dir, env } = ledger();
      const run = await shell(env, 'echo $$; sleep 60 & echo $!; wait', 300, at.terminal);
      expect(run.stopped).toBe(true);
      expect(run.printed).toHaveLength(2);
      await gone(run.printed.map(Number));
      expect(holdsIn(dir)).toEqual([]);
      // The whole line, so nothing of the first run still counts.
      expect((await shell(env, 'echo 0', 60_000)).code).toBe(0);
    },
    30_000,
  );

  test.each(WHERE)(
    'at the limit it is asked to end first $where, and so is a child',
    async (at) => {
      const { env } = ledger();
      // The child has neither the environment nor the descriptor (3): its parent alone tells whose it is.
      const script = 'trap "echo bye; exit 1" TERM; env -i sleep 60 3>&- & echo $!; wait';
      const run = await shell(env, script, 300, at.terminal);
      expect(run).toMatchObject({ code: 1, stopped: true, printed: [expect.any(String), 'bye'] });
      expect(run.printed.map(Number).filter(isProcessRunning)).toEqual([]);
    },
    30_000,
  );

  test.each(WHERE)(
    'whoever is stopped is asked to first $where, once, in a session of its own too, and gets its time',
    async (at) => {
      const { env } = ledger();
      // What it says once it was asked, a moment later than the others are gone, is written all the same.
      const asks = (name: string, stays: string) =>
        `trap "echo ${name}" TERM; echo $$; sleep 60 & wait; sleep ${stays}`;
      const away = `Bun.spawn(['sh','-c','${asks('away', '0.5')}; echo ended'],{detached:true,stdio:['ignore','inherit','ignore']}).unref()`;
      const script = `bun -e '${away.replaceAll("'", "'\\''")}'; sh -c '${asks('beside', '0.1')}' & exit 3`;
      // The command ends when both are there: no limit to be reached before `bun` is.
      const run = await shell(env, script, 60_000, at.terminal);
      expect(run).toMatchObject({ code: 3, stopped: false });
      const pids = run.printed.filter((word) => /^\d+$/.test(word)).map(Number);
      expect(pids).toHaveLength(2);
      expect(pids.filter(isProcessRunning)).toEqual([]);
      const said = run.printed.filter((word) => !/^\d+$/.test(word));
      expect(said.sort()).toEqual(['away', 'beside', 'ended']);
    },
    30_000,
  );

  test.each(WHERE)(
    'one that ignores the stop is ended $where, wherever it moved',
    async (at) => {
      const { env } = ledger();
      // `bun` has no shell's job control: `detached` is a session of its own, out of the group's reach.
      const away = `Bun.spawn(['sh','-c','trap "" TERM HUP; echo $$; sleep 60 & wait'],{detached:true,stdio:['ignore','inherit','ignore']}).unref()`;
      // And one with none of the run's environment: the group finds it, or the descriptor it inherited.
      const bare = `env -i sh -c 'trap "" TERM; echo $$; sleep 60 & wait' &`;
      const run = await shell(
        env,
        `trap "" TERM; echo $$; bun -e '${away.replaceAll("'", "'\\''")}'; ${bare} wait`,
        1_500,
        at.terminal,
      );
      expect(run.stopped).toBe(true);
      expect(run.printed).toHaveLength(3);
      // Ended before the caller was answered, and so before the place was given back.
      expect(run.printed.map(Number).filter(isProcessRunning)).toEqual([]);
    },
    30_000,
  );

  test.each(WHERE)(
    'a child that ignores the stop is ended $where, though its parent went and it kept no mark',
    async (at) => {
      const { env } = ledger();
      // Neither the environment nor the descriptor (3), and an orphan as soon as the parent is asked.
      const child = `env -i sh -c 'trap "" TERM; echo $$; sleep 60 & wait' 3>&- &`;
      const run = await shell(env, `trap "exit 1" TERM; ${child} wait`, 1_000, at.terminal);
      expect(run).toMatchObject({ code: 1, stopped: true, printed: [expect.any(String)] });
      expect(run.printed.map(Number).filter(isProcessRunning)).toEqual([]);
    },
    30_000,
  );

  test.each([
    ['in its group', 'sleep 60 & echo $!; exit 3'],
    ['without its environment', 'env -i sleep 60 & echo $!; exit 3'],
    // `bun` gives it a session of its own: only the run's environment finds it.
    [
      'in a session of its own',
      `bun -e 'console.log(Bun.spawn(["sleep","60"],{detached:true,stdio:["ignore","ignore","ignore"]}).pid); process.exit(3)'`,
    ],
  ])(
    'what the command leaves running %s is stopped before its place is given back',
    async (_where, script) => {
      for (const { terminal } of WHERE) {
        const { dir, env } = ledger();
        const run = await shell(env, script, 60_000, terminal);
        // The command's own answer: it kept the limit, and what it left is no reason to refuse it.
        expect(run).toMatchObject({ code: 3, stopped: false });
        expect(run.printed.map(Number).filter(isProcessRunning)).toEqual([]);
        expect(holdsIn(dir)).toEqual([]);
      }
    },
    30_000,
  );

  // A pipeline's other half shares that group, and a waiter in the ledger looks at every hold there is.
  test('nothing beside the command is stopped: not its neighbour, not who reads the hold', async () => {
    const { dir, env } = ledger();
    const reader = `const { openSync } = require('node:fs'); const { Glob } = Bun;
      while ([...new Glob('*').scanSync('${dir}/holds')].length === 0) await Bun.sleep(5);
      for (const name of new Glob('*').scanSync('${dir}/holds')) openSync('${dir}/holds/' + name, 'r');
      console.log('looks'); await Bun.sleep(30_000);`;
    const beside = Bun.spawn(['bun', '-e', reader], {
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 25_000,
    });
    const looks = beside.stdout.getReader().read();
    const run = await shell(env, 'sleep 60', 1_500, true);
    expect(run.stopped).toBe(true);
    expect(new TextDecoder().decode((await looks).value)).toBe('looks\n');
    expect(isProcessRunning(beside.pid)).toBe(true);
    beside.kill('SIGKILL');
    await beside.exited;
  }, 30_000);

  test('what is about to end by itself may: a pipe’s last lines are written', async () => {
    const { env } = ledger();
    // The reader of a process substitution, as a shell leaves it behind.
    const run = await shell(env, '{ trap "exit" TERM; sleep 0.2; echo last; } & exit 0', 60_000);
    expect(run).toMatchObject({ code: 0, stopped: false, printed: ['last'] });
  }, 30_000);

  test('the wall clock neither ends a run nor extends one', async () => {
    const { env } = ledger();
    const real = Date.now();
    const clock = spyOn(Date, 'now');
    try {
      clock.mockReturnValueOnce(real).mockReturnValue(real + 86_400_000);
      expect((await shell(env, 'sleep 0.3', 20_000)).stopped).toBe(false);
      clock.mockReturnValue(real - 86_400_000);
      expect((await shell(env, 'sleep 60', 300)).stopped).toBe(true);
    } finally {
      clock.mockRestore();
    }
  }, 30_000);

  test('a command that cannot be started leaves its place too', async () => {
    const { dir, env } = ledger();
    const refused = withHeavy(requestIn(env), (child) =>
      runShort({
        command: ['/no/such/program'],
        env: {},
        cwd: '/',
        hold: child.short as string,
        stdio: ['inherit', 'inherit', 'inherit', ...child.fds],
      }),
    );
    await expect(refused).rejects.toThrow();
    expect(holdsIn(dir)).toEqual([]);
  }, 30_000);
});

describe.skipIf(NO_FLOCK)('a short run whose wrapper is killed', () => {
  // Between the command's start and the word to the watcher: a loaded machine stops it there for long.
  test('before it could say which group its command leads: all of that group is ended', async () => {
    const { dir } = ledger();
    const hold = join(dir, 'holds', `1-${crypto.randomUUID()}`);
    const command = Bun.spawn(['sh', '-c', 'echo $$; env -i sleep 60 & echo $! .; wait'], {
      env: { ...Bun.env, [HEAVY_HOLD_ENV]: hold },
      detached: true,
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 25_000,
    });
    let printed = '';
    for await (const chunk of command.stdout) {
      printed += new TextDecoder().decode(chunk);
      if (printed.includes('.')) break;
    }
    const run = printed.match(/\d+/g)?.map(Number) ?? [];
    pids.push(...run);
    expect(run).toHaveLength(2);
    // Nothing on its pipe, and the pipe closed.
    Bun.spawn([process.execPath, WATCH, hold], { stdio: ['ignore', 'ignore', 'inherit'] });
    await gone(run);
  }, 30_000);

  // Ctrl-Z: its timer stands still with it, and one of three places was gone until somebody came back.
  test('or suspended past the limit: it is ended with its command, and its place is free', async () => {
    const { dir, env } = ledger();
    const source = `
      import { withHeavy } from ${JSON.stringify(HEAVY)};
      import { runShort } from ${JSON.stringify(RUN)};
      await withHeavy(${JSON.stringify(requestIn(env))}, (child) => runShort({
        // It suspends the wrapper, and not itself: nobody is left then to end it but the watcher.
        command: ['sh', '-c', 'echo $$; kill -STOP $PPID; sleep 60 & wait'],
        env: { ...Bun.env, ...child.env }, cwd: '/', hold: child.short, terminal: false,
        stdio: ['ignore', 'inherit', 'inherit', ...child.fds], suspendedMs: 1_000,
      }));`;
    const wrapper = Bun.spawn(['bun', '-e', source], {
      env: { ...Bun.env, ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 25_000,
    });
    const { value } = await wrapper.stdout.getReader().read();
    const command = Number.parseInt(new TextDecoder().decode(value), 10);
    pids.push(command);
    expect(holdsIn(dir)).toHaveLength(1);
    await wrapper.exited;
    expect(wrapper.signalCode).toBe('SIGKILL');
    await gone([command]);
    // The whole line, which it had.
    expect((await shell(env, 'echo 0', 60_000)).code).toBe(0);
    expect(holdsIn(dir)).toEqual([]);
  }, 20_000);

  // SIGKILL runs no handler, and to the whole group it is what a harness does to a command it gives up.
  test.each([
    ['the wrapper', false],
    ['the wrapper', true],
    ['its whole process group', false],
    ['its whole process group', true],
  ])(
    'SIGKILL to %s, the terminal kept: %p: no command, no place',
    async (whom, terminal) => {
      const { dir, env } = ledger();
      const source = `
      import { withHeavy } from ${JSON.stringify(HEAVY)};
      import { runShort } from ${JSON.stringify(RUN)};
      await withHeavy(${JSON.stringify(requestIn(env))}, (child) => runShort({
        // The last has none of the run's environment: the process group or the descriptor finds it.
        command: ['sh', '-c', 'trap "" TERM HUP; echo $$; sleep 60 & echo $!; env -i sleep 60 & echo $! .; wait'],
        env: { ...Bun.env, ...child.env }, cwd: '/', hold: child.short, terminal: ${terminal},
        stdio: ['ignore', 'inherit', 'inherit', ...child.fds],
      }));`;
      const wrapper = Bun.spawn(['bun', '-e', source], {
        env: { ...Bun.env, ...env },
        // A group of its own, as a shell gives a job: the signal below must not reach this test.
        detached: true,
        stdio: ['ignore', 'pipe', 'inherit'],
        timeout: 25_000,
      });
      let printed = '';
      const reader = wrapper.stdout.getReader();
      while (!printed.includes('.')) {
        const { value, done } = await reader.read();
        if (done) expect.unreachable(`the wrapper ended before its command: ${printed}`);
        printed += new TextDecoder().decode(value);
      }
      const run = printed.match(/\d+/g)?.map(Number) ?? [];
      pids.push(...run);
      expect(run).toHaveLength(3);
      process.kill(whom === 'the wrapper' ? wrapper.pid : -wrapper.pid, 'SIGKILL');
      await gone(run);
      // The file is a dead one's until somebody looks; the place is free at once.
      expect((await shell(env, 'echo 0', 60_000)).code).toBe(0);
      expect(holdsIn(dir)).toEqual([]);
    },
    40_000,
  );
});

describe.skipIf(NO_FLOCK)('a short run started from a terminal', () => {
  /** `x heavy run --short -- sh -c script` in a session with a terminal, once it printed `ready`. */
  const typed = async (script: string, keys: string) => {
    const { env } = ledger();
    const { CI: _ci, [HEAVY_HOLD_ENV]: _hold, ...rest } = Bun.env;
    for (const name of CI_RUNNER_ENV) delete rest[name];
    let screen = '';
    let typedAt = 0;
    const run = Bun.spawn(
      ['bun', join(import.meta.dir, 'bin.ts'), 'heavy', 'run', '--short', '--', 'sh', '-c', script],
      {
        cwd: '/',
        env: { ...rest, ...env },
        timeout: 25_000,
        terminal: {
          cols: 200,
          data(terminal, data) {
            const before = screen.includes('ready');
            screen += new TextDecoder().decode(data);
            if (before || !screen.includes('ready')) return;
            typedAt = Date.now();
            terminal.write(keys);
          },
        },
      },
    );
    return { code: await run.exited, screen, typedAt };
  };

  test('the command has it: a prompt there is written, and what is typed is read', async () => {
    const run = await typed('echo ready >/dev/tty; read word </dev/tty; echo "[$word]"', 'typed\r');
    expect(run.screen).toContain('[typed]');
    expect(run.code).toBe(0);
  }, 30_000);

  test('Ctrl-C reaches it once, and what it left behind is stopped', async () => {
    const run = await typed(
      // Still there for a moment after the first: a second one would be said as well.
      'trap "date +caught.%s%3N." INT; sleep 60 & echo "pid $!."; echo ready; wait; sleep 0.3; exit 5',
      '\u0003',
    );
    const [first = 0, ...again] = [...run.screen.matchAll(/caught\.(\d+)\./g)].map((at) =>
      Number(at[1]),
    );
    expect(first).toBeGreaterThan(0);
    // One that is still there after the grace is sent another, as `handOff` says: a slow machine's.
    // Counted from the key: that machine says the first late, and the other then seemed too early.
    expect(again.filter((at) => at - run.typedAt < INTERRUPT_GRACE_MS)).toEqual([]);
    expect(run.code).toBe(5);
    const left = Number(/pid (\d+)\./.exec(run.screen)?.[1]);
    pids.push(left);
    expect(isProcessRunning(left)).toBe(false);
  }, 30_000);
});
