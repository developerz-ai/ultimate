// What a red run says about the machine it ran on: that it stood still, with the time, or that it did
// not. The words are read off beats built by hand; the run itself is the real script over real git.

import { describe, expect, test } from 'bun:test';
// why: Bun has no synchronous listing.
import { readdirSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
import { tempTree } from '@ultimat3/testing';
import { repoRoot } from './lib/run';
import { type Beat, beatsUntil, machineSaid, runBeside, speaks } from './machine-beat';

const beat = (second: number, startMs = 30, diskMs = 5, files: readonly string[] = []): Beat => ({
  at: new Date(Date.UTC(2026, 11, 23, 16, 27, second)),
  startMs,
  diskMs,
  files,
});

describe('unit · machine-beat · what the beats say', () => {
  test('a machine that stood still: from when to when, and what was slow', () => {
    const said = machineSaid([beat(1), beat(3, 11_200), beat(16, 40, 8_000), beat(25)]);
    expect(said).toBe(
      'the machine was slow in 2 of 4 beats, between 16:27:03 and 16:27:24 UTC: starting git took up to 11.20 s, writing a small file up to 8.00 s. A test that ran out of time then may have waited for the machine',
    );
  });

  test('the test files of the slow beats, the one that ran through most of them first', () => {
    const said = machineSaid([
      beat(1, 30, 5, ['early.test.ts']),
      beat(3, 30, 2_000, ['a.test.ts', 'b.test.ts']),
      beat(6, 30, 7_000, ['b.test.ts']),
    ]);
    expect(said).toEndWith('waited for the machine. Running then: b.test.ts, a.test.ts');
  });

  test('forty files by name, the rest as a number: a run that was slow throughout stays a line', () => {
    const files = Array.from({ length: 43 }, (_, n) => `${String(n)}.test.ts`);
    expect(machineSaid([beat(1, 30, 2_000, files)])).toEndWith('38.test.ts, 39.test.ts and 3 more');
  });

  test('a green run says nothing, unless a beat was late', () => {
    expect(speaks(0, [beat(1), beat(2, 30, 700)])).toBe(false);
    expect(speaks(0, [beat(1), beat(2, 30, 1_100)])).toBe(true);
    expect(speaks(1, [beat(1)])).toBe(true);
  });

  test('one that did not: the slowest beat, so nobody blames the runner', () => {
    expect(machineSaid([beat(1), beat(2, 180, 40)])).toBe(
      'the machine kept its pace: over 2 beats starting git took up to 0.18 s, writing a small file up to 0.04 s. A test that ran out of time did so by itself',
    );
  });
});

describe('unit · machine-beat · the run', () => {
  test('it beats once at least, and until the command is over', async () => {
    const over = Promise.withResolvers<void>();
    let n = 0;
    const beats = await beatsUntil(
      over.promise,
      async () => {
        n += 1;
        if (n === 3) over.resolve();
        return beat(n);
      },
      0,
    );
    expect(beats.map(({ at }) => at.getUTCSeconds())).toEqual([1, 2, 3]);
    expect(await beatsUntil(Promise.resolve(), async () => beat(9))).toHaveLength(1);
  });

  // Every beat is late at a threshold of 0. The command names its file where it is told to, which
  // fails unless that is a directory, and ends once a beat that could see the name is over: a beat
  // changes its file twice at most, so the third change is the next one's.
  test('a green run that was slow names the files that ran, in the directory the command was given', async () => {
    await using tree = tempTree('machine-beat-');
    const child = `
      import { readdirSync, statSync, writeFileSync } from 'node:fs';
      const file = ${JSON.stringify(`${repoRoot()}/scripts/slow.test.ts`)};
      writeFileSync(process.env.ULTIMATE_RUNNING_FILES + '/' + process.pid, file);
      const disk = ${JSON.stringify(tree.path)};
      const written = () => readdirSync(disk).map((name) => statSync(disk + '/' + name).mtimeMs)[0];
      for (let changes = 0, last = written(); changes < 3; await Bun.sleep(1)) {
        const now = written();
        if (now !== last) changes += 1;
        last = now;
      }
    `;
    const watch = { slowMs: 0, every: 0, disk: tree.path };
    const { code, said } = await runBeside([process.execPath, '-e', child], watch);
    expect(code).toBe(0);
    expect(said).toStartWith('the machine was slow in ');
    expect(said).toEndWith('Running then: scripts/slow.test.ts');
    expect(readdirSync(tree.path)).toEqual([]);
  });

  test('on a machine that is never late a green run has no line, a red one says so', async () => {
    const never = { slowMs: Number.POSITIVE_INFINITY, disk: tmpdir() };
    const run = (code: number) =>
      runBeside([process.execPath, '-e', `process.exit(${String(code)})`], never);
    expect(await run(0)).toEqual({ code: 0, said: undefined });
    expect((await run(3)).said).toStartWith('the machine kept its pace');
  });

  test.each([
    { code: 0, says: false },
    { code: 3, says: true },
  ])('the command`s exit $code is the script`s, and only a red one talks', ({ code, says }) => {
    const script = `${repoRoot()}/scripts/machine-beat.ts`;
    const command = [process.execPath, '-e', `console.log('mine'); process.exit(${String(code)})`];
    const ran = Bun.spawnSync([process.execPath, script, ...command], {
      env: { ...Bun.env, RUNNER_TEMP: tmpdir() },
      timeout: 30_000,
    });
    expect(ran.exitCode).toBe(code);
    expect(ran.stdout.toString()).toBe('mine\n');
    const said = ran.stderr.toString();
    // This machine may be slow meanwhile, which a green run says too.
    if (says) expect(said).toStartWith('::notice title=The machine beside this run::the machine ');
    else expect(said).not.toContain('the machine kept its pace');
  });
});
