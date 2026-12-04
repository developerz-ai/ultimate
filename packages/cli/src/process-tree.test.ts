// The process table a memory plan measures: who is whose child, and what each holds resident.

import { describe, expect, test } from 'bun:test';
import {
  childPeaks,
  readProcessTable,
  treeRssBytes,
  watchTree,
  watchTreeLabelled,
} from './process-tree';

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
  test("each direct child's peak, kept across samples, counts what that child spawned", () => {
    const peaks = new Map<number, number>();
    // 11 is a worker whose test runs a compiler (13, its child); 12 is a worker on its own.
    const first = table({
      10: { ppid: 1, kb: 1 },
      11: { ppid: 10, kb: 500 },
      13: { ppid: 11, kb: 1_000 },
      12: { ppid: 10, kb: 100 },
    });
    childPeaks(10, readProcessTable(first.read, first.list), peaks);
    const later = table({
      10: { ppid: 1, kb: 1 },
      11: { ppid: 10, kb: 200 },
      12: { ppid: 10, kb: 700 },
    });
    childPeaks(10, readProcessTable(later.read, later.list), peaks);
    expect(peaks.get(11)).toBe(1_500 * 1024);
    expect(peaks.get(12)).toBe(700 * 1024);
    // The compiler is counted under its worker, never as a worker of its own.
    expect(peaks.has(13)).toBe(false);
  });
});

describe('unit · the gate peak', () => {
  test('no reading of the root is no measurement, never a peak of zero', () => {
    const stop = watchTree(
      10,
      1000,
      () => new Map(),
      () => () => false,
    );
    expect(stop()).toBeUndefined();
  });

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
          return true;
        };
      },
    );
    tick();
    tick();
    expect(stop()).toBe(1000 * 1024);
    expect(stopped).toBe(true);
  });
});

test('one peak counts nested pools once, not at their independent maxima', () => {
  let live = ['lint'];
  let time = 1;
  const sampler = watchTreeLabelled(10, 1000, {
    phases: () => live,
    now: () => time,
    repeat: () => () => true,
    pool: (pid) => (pid === 11 ? 'workers' : pid === 13 ? 'compiler' : undefined),
  });
  const record = (rows: Parameters<typeof table>[0]) => {
    const { read, list } = table(rows);
    sampler.sample(readProcessTable(read, list));
  };
  record({});
  expect(sampler.peak()).toBeUndefined();
  record({ 10: { ppid: 1, kb: 10 }, 11: { ppid: 10, kb: 500 } });
  live = ['unit', 'typecheck'];
  time = 2;
  record({
    10: { ppid: 1, kb: 20 },
    11: { ppid: 10, kb: 100 },
    12: { ppid: 11, kb: 50 },
    13: { ppid: 11, kb: 400 },
    14: { ppid: 10, kb: 30 },
    15: { ppid: 1, kb: 9000 },
  });
  live.pop();
  record({ 10: { ppid: 1, kb: 1 } });
  expect(sampler.peak()).toEqual({
    peakBytes: 600 * 1024,
    at: 2,
    phases: ['unit', 'typecheck'],
    pools: [
      { label: 'compiler', bytes: 400 * 1024 },
      { label: 'workers', bytes: 150 * 1024 },
    ],
    parentBytes: 20 * 1024,
    unknownBytes: 30 * 1024,
  });
  expect(sampler.stop()).toBe(true);
});
