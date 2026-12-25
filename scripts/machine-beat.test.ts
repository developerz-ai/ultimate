// What a red run says about the machine it ran on: that it stood still, with the time, or that it did
// not. The words are read off beats built by hand; the run itself is the real script over real git.

import { describe, expect, test } from 'bun:test';
import { repoRoot } from './lib/run';
import { type Beat, beatsUntil, machineSaid } from './machine-beat';

const beat = (second: number, startMs = 30, diskMs = 5): Beat => ({
  at: new Date(Date.UTC(2026, 11, 23, 16, 27, second)),
  startMs,
  diskMs,
});

describe('unit · machine-beat · what the beats say', () => {
  test('a machine that stood still: from when to when, and what was slow', () => {
    const said = machineSaid([beat(1), beat(3, 11_200), beat(16, 40, 8_000), beat(25)]);
    expect(said).toBe(
      'the machine was slow in 2 of 4 beats, between 16:27:03 and 16:27:24 UTC: starting git took up to 11.20 s, writing a small file up to 8.00 s. A test that ran out of time then may have waited for the machine',
    );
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

  test.each([
    { code: 0, says: false },
    { code: 3, says: true },
  ])('the command`s exit $code is the script`s, and only a red one talks', ({ code, says }) => {
    const script = `${repoRoot()}/scripts/machine-beat.ts`;
    const command = [process.execPath, '-e', `console.log('mine'); process.exit(${String(code)})`];
    const ran = Bun.spawnSync([process.execPath, script, ...command], { timeout: 30_000 });
    expect(ran.exitCode).toBe(code);
    expect(ran.stdout.toString()).toBe('mine\n');
    expect(ran.stderr.toString().includes('::notice title=The machine beside this run::')).toBe(
      says,
    );
  });
});
