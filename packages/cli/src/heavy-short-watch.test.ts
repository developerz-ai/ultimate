// Who counts as a short run's process: one that an earlier look found, for as long as it is there.

import { afterEach, describe, expect, test } from 'bun:test';
// why: a program file nobody may read; Bun ships no copy-with-mode or temp-directory primitive.
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { holdersOf } from './heavy-short-watch';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const startOf = (pid: number): string => {
  const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
};

// Only procfs refuses an environment; `ps` lists every process there is.
describe.skipIf(process.platform !== 'linux')('the processes of a short run', () => {
  // What a killed process does for its last moment, held still: the kernel hides the environment of a
  // program its user may not read, as it does of one that gave its memory back and is not gone yet.
  test('one an earlier look found counts while it is there, though its environment is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'heavy-short-watch-'));
    dirs.push(dir);
    const hold = join(dir, 'hold');
    const program = join(dir, 'sh');
    copyFileSync(realpathSync('/bin/sh'), program);
    chmodSync(program, 0o111);
    const child = Bun.spawn([program, '-c', 'echo ready; read word'], {
      env: {},
      stdio: ['pipe', 'pipe', 'inherit'],
      timeout: 20_000,
    });
    await child.stdout.getReader().read();
    const start = startOf(child.pid);

    expect(await holdersOf(hold)).toEqual([]);
    expect(await holdersOf(hold, new Map([[child.pid, start]]))).toEqual([child.pid]);
    // A later process of the same number is somebody else's.
    expect(await holdersOf(hold, new Map([[child.pid, `${start}0`]]))).toEqual([]);

    child.stdin.end();
    await child.exited;
    expect(await holdersOf(hold, new Map([[child.pid, start]]))).toEqual([]);
  }, 30_000);

  test('one that is gone is asked about once, and one that is there at every look', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'heavy-short-watch-'));
    dirs.push(dir);
    const hold = join(dir, 'hold');
    const [stays, ends] = [0, 1].map(() =>
      Bun.spawn(['/bin/sh', '-c', 'read word'], { env: {}, stdin: 'pipe', timeout: 20_000 }),
    ) as [Bun.PipedSubprocess, Bun.PipedSubprocess];
    const seen = new Map([stays, ends].map(({ pid }) => [pid, startOf(pid)]));
    // Of an earlier process, whose number the first one has now.
    const reused = new Map([[stays.pid, `${startOf(stays.pid)}0`]]);

    expect((await holdersOf(hold, seen)).toSorted()).toEqual([stays.pid, ends.pid].toSorted());
    ends.stdin.end();
    await ends.exited;
    expect(await holdersOf(hold, seen)).toEqual([stays.pid]);
    expect([...seen.keys()]).toEqual([stays.pid]);
    expect(await holdersOf(hold, reused)).toEqual([]);
    expect(reused.size).toBe(0);

    stays.stdin.end();
    await stays.exited;
  }, 30_000);
});
