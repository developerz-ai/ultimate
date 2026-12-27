// `x heavy run --short` and both lines in `x heavy status`, as a caller meets them: exit codes, streams,
// the finding at the limit, and a command that ends with its wrapper.

import { afterEach, describe, expect, test } from 'bun:test';
// why: a temp ledger per test; Bun ships no mkdtemp.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { runHeavy } from './cmd-heavy';
import { heavySpec } from './cmd-heavy-spec';
import { inOneQueue } from './cmd-heavy-status';
import type { CommandContext } from './command';
import { exec } from './exec';
import { CI_RUNNER_ENV } from './heavy-env';
import { isProcessRunning } from './heavy-holders';
import { SHORT_LIMIT_MS } from './heavy-short';
import { parseArgs } from './parse';

// flock(2) does not exist on Windows, where admission is off (`heavy-flock.ts`).
const NO_FLOCK = process.platform === 'win32';
const BIN = join(import.meta.dir, 'bin.ts');
const dirs: string[] = [];
const started: { kill(signal: 'SIGKILL'): void }[] = [];
afterEach(() => {
  for (const child of started.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Env = Record<string, string | undefined>;

function ledgerEnv(memory = '12g'): Env {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-cmd-short-'));
  dirs.push(dir);
  const { CI: _ci, ULTIMATE_HEAVY_HOLD: _hold, ...rest } = Bun.env;
  for (const name of CI_RUNNER_ENV) delete rest[name];
  return { ...rest, ULTIMATE_HEAVY_DIR: dir, ULTIMATE_HEAVY_MEMORY: memory };
}

const x = (args: readonly string[], env: Env) => {
  const child = Bun.spawn(['bun', BIN, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  started.push(child);
  return child;
};

async function finished(child: ReturnType<typeof x>) {
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}

/** A command inside a reservation, once it has printed its pid. */
async function holding(env: Env, args: readonly string[]) {
  const child = x(['heavy', 'run', ...args, '--', 'sh', '-c', 'echo $$; exec sleep 60'], env);
  const { value } = await child.stdout.getReader().read();
  return { child, pid: Number(new TextDecoder().decode(value).trim()) };
}

const statusOf = async (env: Env) =>
  JSON.parse((await finished(x(['heavy', 'status', '--json'], env))).out).data;

const contextOf = (argv: readonly string[], env: Env): CommandContext => ({
  args: parseArgs(argv, [heavySpec]),
  cwd: import.meta.dir,
  runner: exec,
  env,
  bunVersion: Bun.version,
});

describe.skipIf(NO_FLOCK)('x heavy run --short', () => {
  test('passes the exit code through and keeps stdout the child’s', async () => {
    const run = await finished(
      x(['heavy', 'run', '--short', '--', 'sh', '-c', 'echo out; exit 7'], ledgerEnv()),
    );
    expect([run.code, run.out]).toEqual([7, 'out\n']);
  }, 60_000);

  test('at the limit it ends with its own code, and the fix is the same line without --short', async () => {
    const argv = ['heavy', 'run', '--short', '--label', 'slow one', '--', 'sh', '-c', 'sleep 60'];
    const env = ledgerEnv();
    const result = await runHeavy(contextOf(argv, env), 300);
    expect(result).toMatchObject({ ok: false, exitCode: 124 });
    expect(result.data).toMatchObject({ exitCode: 124, started: true });
    expect(result.findings).toHaveLength(1);
    expect(result.findings?.[0]).toMatchObject({
      code: 'X_HEAVY_NOT_SHORT',
      fix: "x heavy run --label 'slow one' -- sh -c 'sleep 60'",
    });
    expect(result.findings?.[0]?.cause).toContain('still running after 0.3s');
    expect((await statusOf(env)).short).toMatchObject({ usedMb: 0, holds: [], queue: [] });
    expect(SHORT_LIMIT_MS).toBe(60_000);
  }, 60_000);

  // The ledger is a directory of files that outlive a killed run, and the finding is published.
  test('a credential in the command line is neither in the ledger nor in what is printed', async () => {
    const env = { ...ledgerEnv(), API_TOKEN: 'tok-from-env' };
    const all = 'find "$ULTIMATE_HEAVY_DIR" -type f -exec cat {} + # tok-from-env';
    const command = ['env', 'API_KEY=sk-live-1', 'sh', '-c', all];
    for (const line of [['--short'], []]) {
      const run = await finished(x(['heavy', 'run', ...line, '--', ...command], env));
      expect(run.out).toContain('"label":"env API_KEY=[redacted] sh"');
      expect(run.out + run.err).not.toMatch(/sk-live-1|tok-from-env/);
    }
    const slow = ['--label', 'as tok-from-env', '--', 'sh', '-c', 'sleep 60 # tok-from-env'];
    const argv = ['heavy', 'run', '--short', ...slow, '--password', 'two words'];
    const { findings } = await runHeavy(contextOf(argv, env), 300);
    expect(findings?.[0]).toMatchObject({
      cause: expect.stringContaining('"as [redacted]" does not belong'),
      fix: "x heavy run --label 'as [redacted]' -- sh -c 'sleep 60 # [redacted]' --password '[redacted]'   # each [redacted] is a value that is not shown: put yours there",
    });
  }, 60_000);

  test('a credential the command is given as an argument is cut from the label too', async () => {
    const env = ledgerEnv();
    const all = 'find "$ULTIMATE_HEAVY_DIR" -type f -exec cat {} +';
    const words = ['--', 'sh', '-c', all, 'sh', '--token', 'tok-from-argv'];
    const run = await finished(x(['heavy', 'run', '--label', 'as tok-from-argv', ...words], env));
    expect(run.out).toContain('"label":"as [redacted]"');
    expect(run.out + run.err).not.toContain('tok-from-argv');
    // Named without a label by its first words, one of which has the value before the flag does.
    const slow = ['--', 'sh', '-c', 'sleep 60 # tok-from-argv', 'sh', '--token=tok-from-argv'];
    for (const label of [['--label', 'as tok-from-argv'], []]) {
      const argv = ['heavy', 'run', '--short', ...label, ...slow];
      const { findings } = await runHeavy(contextOf(argv, env), 300);
      expect(findings?.[0]?.fix).toContain(
        "-- sh -c 'sleep 60 # [redacted]' sh '--token=[redacted]'",
      );
      expect(JSON.stringify(findings)).not.toContain('tok-from-argv');
    }
  }, 60_000);

  // One of three characters is looked for in no output, and all the same in what names the run.
  test.each(['tok-from-argv', 'k3y'])(
    'nor is it in the folder the run is named with: %s',
    async (token) => {
      const env = ledgerEnv();
      const cwd = join(env['ULTIMATE_HEAVY_DIR'] as string, `preview-${token}`);
      mkdirSync(cwd);
      const all = 'cat "$ULTIMATE_HEAVY_DIR"/holds/*';
      const argv = ['heavy', 'run', '--', 'sh', '-c', `${all} >all`, 'sh', '--token', token];
      expect(await runHeavy({ ...contextOf(argv, env), cwd })).toMatchObject({ exitCode: 0 });
      // Run in that folder all the same, and named without it.
      expect(JSON.parse(readFileSync(join(cwd, 'all'), 'utf8')).cwd).toEndWith(
        '/preview-[redacted]',
      );
    },
    60_000,
  );

  test('a word that is no program is named without its credential', async () => {
    const argv = ['heavy', 'run', '--', 'API_KEY=sk-live-1', 'bun', 'test'];
    const { findings } = await runHeavy(contextOf(argv, ledgerEnv()));
    expect(findings?.[0]?.cause).toBe('"API_KEY=[redacted]" is not an executable on PATH');
    expect(findings?.[0]?.fix).not.toContain('sk-live-1');
  });

  test('a command inside it that wants the main line is refused, and nothing waits', async () => {
    const inner = ['bun', BIN, 'heavy', 'run', '--json', '--', 'sh', '-c', 'echo inner'];
    const run = await finished(x(['heavy', 'run', '--short', '--', ...inner], ledgerEnv()));
    expect(run.code).toBe(1);
    const document = JSON.parse(run.out);
    expect(document.data).toMatchObject({ started: false });
    expect(document.findings[0].code).toBe('X_HEAVY_NOT_SHORT');
    expect(document.findings[0].fix).toContain(`heavy run -- bun ${BIN} heavy run --json -- sh`);
  }, 60_000);

  test.each([
    ['12g', 'short', 832],
    // One line: it goes where every run goes, at what a run there is taken to need.
    ['8g', 'main', 4288],
  ] as const)(
    'with no --mb at %s it asks the %s line for %d MB',
    async (memory, line, mb) => {
      const env = ledgerEnv(memory);
      const { pid } = await holding(env, ['--short', '--label', 'check']);
      const status = await statusOf(env);
      const { holds } = line === 'short' ? status.short : status;
      // The command by its own pid: it outlives a wrapper that is killed.
      process.kill(pid, 'SIGKILL');
      expect(holds).toMatchObject([{ label: 'check', mb }]);
    },
    60_000,
  );

  test('two --short runs inside a --short one are both refused', async () => {
    const inner = `bun ${BIN} heavy run --short -- echo ran`;
    const run = await finished(
      x(['heavy', 'run', '--short', '--', 'sh', '-c', `${inner} & ${inner} & wait`], ledgerEnv()),
    );
    expect(run.out).toBe('');
    expect(run.err.match(/X_HEAVY_NOT_SHORT/g)?.length).toBeGreaterThanOrEqual(2);
  }, 60_000);

  test('more memory than the whole line has is refused before it starts', async () => {
    const argv = ['heavy', 'run', '--short', '--json', '--mb', '4096', '--', 'echo', 'ran'];
    const run = await finished(x(argv, ledgerEnv()));
    expect(run.code).toBe(1);
    const [finding] = JSON.parse(run.out).findings;
    expect(finding.code).toBe('X_HEAVY_NOT_SHORT');
    expect(finding.fix).toContain('heavy run --mb 4096 --json -- echo ran');
  }, 60_000);

  // Ctrl-C too: the command is in a process group of its own, so only the wrapper can pass it on.
  test.each([
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ] as const)(
    '%s to the wrapper ends the command, and answers with its signal',
    async (signal, code) => {
      const { child, pid } = await holding(ledgerEnv(), ['--short']);
      child.kill(signal);
      expect(await child.exited).toBe(code);
      // Forwarded by the wrapper, or by its watcher when the signal came before it listened.
      // real-clock: the command dies on the kernel's time
      while (isProcessRunning(pid)) await Bun.sleep(20);
    },
    60_000,
  );
});

describe.skipIf(NO_FLOCK)('x heavy status', () => {
  // What 33.3.0 answers with a short run on its ledger: one queue, all of it.
  test('the figures at the top are the whole ledger’s, however few lines the reader sees', async () => {
    const env = ledgerEnv();
    const { pid } = await holding(env, ['--short', '--label', 'check']);
    const holds = [{ label: 'check', mb: 832, childPids: [pid] }];
    const two = await statusOf(env);
    const one = await statusOf({ ...env, ULTIMATE_HEAVY_MEMORY: '8g' });
    process.kill(pid, 'SIGKILL');
    expect(two).toMatchObject({ capacityMb: 12_288, usedMb: 832, holds, queue: [] });
    expect(two.main).toMatchObject({ capacityMb: 9792, usedMb: 0, holds: [], queue: [] });
    expect(two.short).toMatchObject({ capacityMb: 2496, usedMb: 832, holds });
    expect(one).toMatchObject({ capacityMb: 8192, usedMb: 832, holds, main: null, short: null });
  }, 60_000);

  test('what the main line holds past its share is not shown as free in the short one', async () => {
    const env = ledgerEnv();
    // More than the 9,792 MB of its own, as a run too big for that takes it, or an older version's.
    const { pid } = await holding(env, ['--mb', '11456']);
    const data = await statusOf(env);
    process.kill(pid, 'SIGKILL');
    // One place of the three is left, and that is what the next short run is measured by.
    expect(data.short).toMatchObject({ capacityMb: 2496, usedMb: 1664, holds: [] });
    expect(data.main.usedMb).toBe(11_456);
    expect(data.usedMb).toBe(11_456);
  }, 60_000);

  test('shows both lines, and how long the oldest entry of each has waited', async () => {
    const env = ledgerEnv();
    const [main, short] = await Promise.all([
      holding(env, ['--label', 'gate', '--mb', '9792']),
      holding(env, ['--label', 'biome', '--mb', '2496', '--short']),
    ]);
    const waits = [
      x(['heavy', 'run', '--label', 'next gate', '--mb', '9000', '--', 'true'], env),
      x(['heavy', 'run', '--label', 'next check', '--short', '--', 'true'], env),
    ];
    // Each says that it waits once it stands in its line.
    await Promise.all(waits.map((one) => one.stderr.getReader().read()));
    const data = await statusOf(env);
    expect(data).toMatchObject({ capacityMb: 12_288, usedMb: 12_288 });
    const labels = (all: readonly { label: string }[]) => all.map((one) => one.label);
    expect(labels(data.holds).sort()).toEqual(['biome', 'gate']);
    expect(labels(data.queue).sort()).toEqual(['next check', 'next gate']);
    // Oldest first, whichever line it stands in.
    expect(data.oldestWaitMs).toBe(data.queue[0].ageMs);
    expect(data.queue[0].ageMs).toBeGreaterThanOrEqual(data.queue[1].ageMs);
    expect(data.main).toMatchObject({ capacityMb: 9792, usedMb: 9792 });
    expect(labels(data.main.holds)).toEqual(['gate']);
    expect(labels(data.main.queue)).toEqual(['next gate']);
    expect(data.main.oldestWaitMs).toBe(data.main.queue[0].ageMs);
    expect(data.short).toMatchObject({
      capacityMb: 2496,
      usedMb: 2496,
      places: 3,
      limitMs: 60_000,
      holds: [{ label: 'biome', wrapperAlive: true, childPids: [short.pid] }],
      queue: [{ label: 'next check' }],
    });
    expect(data.short.oldestWaitMs).toBe(data.short.queue[0].ageMs);
    const { out } = await finished(x(['heavy', 'status'], env));
    expect(out).toMatch(
      /^short line: 2496 of 2496 MB reserved, 1 running, 1 queued; .*; oldest waiting \d+s$/m,
    );
    expect(out).toMatch(/^short line: running: biome /m);
    expect(out).toMatch(/^short line: queued 1: next check /m);
    // Each line's own figures and age stand above who is in it: the oldest of all may be in the other.
    expect(out).toMatch(
      /^9792 of 9792 MB reserved, 1 running, 1 queued; .*; oldest waiting \d+s\nrunning: gate /m,
    );
    expect(out).toMatch(/^queued 1: next gate /m);
    expect(out).toMatch(
      /12288 of 12288 MB reserved, 2 running, 2 queued; .*; oldest waiting \d+s$/m,
    );
    for (const pid of [main.pid, short.pid]) process.kill(pid, 'SIGKILL');
    await Promise.all(waits.map((one) => one.exited));
  }, 60_000);

  // A clock set back gives whoever joins next an earlier time, and no earlier place.
  test('the two queues are one list, each in its own order', () => {
    const at = (...times: readonly number[]) => times.map((time) => ({ at: time }));
    expect(inOneQueue(at(50, 10, 60), at(20, 55))).toEqual(at(20, 50, 10, 55, 60));
    expect(inOneQueue(at(1), [])).toEqual(at(1));
    expect(inOneQueue([], at(2, 1))).toEqual(at(2, 1));
    // Which of two heads is older is told by the clock that nobody sets, where both have it.
    const [before, after] = [
      { at: 100, up: 1 },
      { at: 50, up: 2 },
    ];
    expect(inOneQueue([before], [after])).toEqual([before, after]);
    expect(inOneQueue([after], [before])).toEqual([before, after]);
  });

  test('with nobody waiting there is no age, and with one line no second one', async () => {
    expect(await statusOf(ledgerEnv())).toMatchObject({
      oldestWaitMs: null,
      short: { oldestWaitMs: null },
    });
    expect(await statusOf(ledgerEnv('4g'))).toMatchObject({
      capacityMb: 4096,
      main: null,
      short: null,
    });
  }, 60_000);
});
