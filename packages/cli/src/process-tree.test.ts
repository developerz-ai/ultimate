// The process table a memory plan measures: who is whose child, and what each holds resident.

import { describe, expect, test } from 'bun:test';
import { childPeaks, readProcessTable, treeRssBytes, watchTree } from './process-tree';

const stat = (pid: number, ppid: number): string =>
  `${String(pid)} (bun test) S ${String(ppid)} 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 1 1 1`;
const table = (rows: Record<number, { ppid: number; kb: number }>) => {
  const files: Record<string, string> = {};
  for (const [pid, row] of Object.entries(rows)) {
    files[`/proc/${pid}/stat`] = stat(Number(pid), row.ppid);
    files[`/proc/${pid}/status`] = `Name:\tbun\nVmRSS:\t   ${String(row.kb)} kB\n`;
  }
  return {
    read: (path: string) => files[path],
    list: () => [...Object.keys(rows), 'self', 'meminfo'],
  };
};

describe('unit · the process tree', () => {
  test('the tree under a root sums every descendant, the root included, nothing beside it', () => {
    const { read, list } = table({
      10: { ppid: 1, kb: 100 },
      11: { ppid: 10, kb: 200 },
      12: { ppid: 11, kb: 300 },
      20: { ppid: 1, kb: 9_000 },
    });
    expect(treeRssBytes(10, readProcessTable(read, list))).toBe(600 * 1024);
  });
  test('a comm with spaces and parens still yields its parent', () => {
    const files: Record<string, string> = {
      '/proc/7/stat': '7 (a) b (c)) S 3 1 1',
      '/proc/7/status': 'VmRSS: 4 kB\n',
    };
    const procs = readProcessTable(
      (path) => files[path],
      () => ['7'],
    );
    expect(procs.get(7)?.ppid).toBe(3);
  });
  test('a process that exits mid-read is skipped, not an error', () => {
    const procs = readProcessTable(
      () => undefined,
      () => ['5'],
    );
    expect(procs.size).toBe(0);
  });
  test("each direct child's own resident peak, kept across samples", () => {
    const peaks = new Map<number, number>();
    const first = table({
      10: { ppid: 1, kb: 1 },
      11: { ppid: 10, kb: 500 },
      12: { ppid: 10, kb: 100 },
    });
    childPeaks(10, readProcessTable(first.read, first.list), peaks);
    const later = table({
      10: { ppid: 1, kb: 1 },
      11: { ppid: 10, kb: 200 },
      12: { ppid: 10, kb: 700 },
    });
    childPeaks(10, readProcessTable(later.read, later.list), peaks);
    expect([...peaks.values()].sort()).toEqual([500 * 1024, 700 * 1024]);
  });
});

describe('unit · the gate peak', () => {
  test('the highest whole-tree total seen across samples', () => {
    const tables = [
      table({ 10: { ppid: 1, kb: 100 }, 11: { ppid: 10, kb: 100 } }),
      table({ 10: { ppid: 1, kb: 100 }, 11: { ppid: 10, kb: 900 } }),
      table({ 10: { ppid: 1, kb: 100 } }),
    ].map(({ read, list }) => readProcessTable(read, list));
    let at = 0;
    let tick = (): void => undefined;
    let stopped = false;
    const stop = watchTree(
      10,
      1000,
      () => tables[Math.min(at++, tables.length - 1)] ?? new Map(),
      (sample) => {
        tick = sample;
        return () => {
          stopped = true;
        };
      },
    );
    tick();
    tick();
    expect(stop()).toBe(1000 * 1024);
    expect(stopped).toBe(true);
  });
});
