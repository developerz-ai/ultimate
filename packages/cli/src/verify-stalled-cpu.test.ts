// The CPU the idle limit reads: procfs and `ps` parsed, a tree found under its roots, and the CPU a
// tree used between two readings — a reaped child's included through its parent, never twice.

import { describe, expect, test } from 'bun:test';
import type { CpuEntry } from './verify-stalled-cpu';
import { cpuSince, parseProcStat, parsePsTime, treeCpu } from './verify-stalled-cpu';

const entry = (parent: number, cpuMs: number, reapedMs = 0): CpuEntry => ({
  parent,
  cpuMs,
  reapedMs,
});

describe('unit · the CPU the idle limit reads', () => {
  test('procfs stat is read past the last parenthesis of comm, reaped children apart', () => {
    // utime 250, stime 30, cutime 40, cstime 2 (ticks of 10 ms).
    const stat = '42 (a) b) c) S 7 42 42 0 -1 4194560 100 0 0 0 250 30 40 2 20 0 1 0 1 1 1';
    expect(parseProcStat(stat)).toEqual({ parent: 7, cpuMs: 2_800, reapedMs: 420 });
    expect(parseProcStat('garbage')).toBeUndefined();
  });

  test('ps time is read in every shape GNU and BSD print', () => {
    expect(parsePsTime('00:00:03')).toBe(3_000);
    expect(parsePsTime('1:01.50')).toBe(61_500);
    expect(parsePsTime('1-00:00:00')).toBe(86_400_000);
    expect(parsePsTime('x')).toBeUndefined();
  });

  test('a tree is its roots and every descendant; a new process counts whole', () => {
    const table = new Map([
      [1, entry(0, 900)],
      [10, entry(1, 5)],
      [11, entry(10, 7)],
      [12, entry(1, 100)],
    ]);
    const tree = treeCpu([10], table);
    expect([...tree.keys()]).toEqual([10, 11]);
    expect(cpuSince(new Map([[10, entry(1, 2)]]), tree)).toBe(10);
  });

  test('a child forked and reaped between two readings is its parent’s work', () => {
    // Never seen alive: only the parent's reaped count says it ran.
    expect(cpuSince(new Map([[10, entry(1, 5)]]), new Map([[10, entry(1, 5, 300)]]))).toBe(300);
  });

  test('a child seen alive, then reaped, counts only what it used since: never twice', () => {
    const before = new Map([
      [10, entry(1, 5)],
      [11, entry(10, 200)],
    ]);
    // 11 used 50 ms more, exited, and 10 reaped it: 250 ms land in 10's reaped count.
    expect(cpuSince(before, new Map([[10, entry(1, 5, 250)]]))).toBe(50);
    // A parent that reaped nothing for it (SIGCHLD ignored) is credited nothing — never less.
    expect(cpuSince(before, new Map([[10, entry(1, 5)]]))).toBe(0);
  });

  test.skipIf(process.platform !== 'linux')(
    'a real parent’s reaped count holds the CPU of the child it waited for',
    async () => {
      // Spins on its OWN CPU time, not the wall clock: a loaded machine still gives it 300 ms of it.
      // With work between the readings: a reading is a system call, and a loop of nothing else spends
      // several times as long in the kernel as it counts here.
      const busy =
        'let sum = 0; while (process.cpuUsage().user < 300_000) for (let at = 0; at < 2_000_000; at += 1) sum += Math.sqrt(at);';
      const parent = Bun.spawn(
        [
          process.execPath,
          '-e',
          `await Bun.spawn([process.execPath, '-e', ${JSON.stringify(busy)}]).exited; console.log('reaped'); await Bun.sleep(5_000);`,
        ],
        { stdout: 'pipe', stderr: 'inherit' },
      );
      try {
        const reader = parent.stdout.getReader();
        await reader.read();
        reader.releaseLock();
        const stat = await Bun.file(`/proc/${String(parent.pid)}/stat`).text();
        expect(parseProcStat(stat)?.reapedMs ?? 0).toBeGreaterThanOrEqual(250);
      } finally {
        parent.kill('SIGKILL');
      }
    },
  );
});
