// The process table, as a memory plan measures it: each process's parent and resident set, read
// from `/proc`. Two readers: the gate's whole-tree peak (`verify-memory.ts`) and each test worker's
// own peak (`worker-peaks.ts`). Linux only; elsewhere the table is empty and nothing is measured.

// why: Bun ships no directory listing primitive.
import { readdirSync } from 'node:fs';
import type { ReadFile } from './cgroup-read';
import { readOrNothing } from './cgroup-read';

export interface ProcEntry {
  readonly ppid: number;
  readonly rssBytes: number;
}

export type ProcessTable = ReadonlyMap<number, ProcEntry>;

/** A repeating sampler that returns its own stop — injected so a test ticks it, never sleeps. */
export type Repeat = (tick: () => void, everyMs: number) => () => void;

/** Unref'd: a sampler must never be what keeps a finished command's process alive. */
export const unrefRepeat: Repeat = (tick, everyMs) => {
  const timer = setInterval(tick, everyMs);
  timer.unref();
  return () => clearInterval(timer);
};

const listProc = (): readonly string[] => {
  try {
    return readdirSync('/proc');
  } catch {
    return [];
  }
};

/** `pid (comm) S ppid …`: the comm may hold spaces and parens, so the fields start after the LAST `)`. */
const parentOf = (stat: string | undefined): number | undefined => {
  if (stat === undefined) return undefined;
  const ppid = Number(
    stat
      .slice(stat.lastIndexOf(')') + 1)
      .trim()
      .split(/\s+/)[1],
  );
  return Number.isInteger(ppid) ? ppid : undefined;
};

const rssOf = (status: string | undefined): number | undefined => {
  const match = /^VmRSS:\s+(\d+) kB/m.exec(status ?? '');
  return match === null ? undefined : Number(match[1]) * 1024;
};

/** Every live process; one that exits between the listing and its read is simply absent. */
export function readProcessTable(
  read: ReadFile = readOrNothing,
  list: () => readonly string[] = listProc,
): ProcessTable {
  const table = new Map<number, ProcEntry>();
  for (const name of list()) {
    if (!/^\d+$/.test(name)) continue;
    const ppid = parentOf(read(`/proc/${name}/stat`));
    // A kernel thread or zombie has no VmRSS: it holds no memory a plan counts.
    const rssBytes = rssOf(read(`/proc/${name}/status`));
    if (ppid !== undefined && rssBytes !== undefined) table.set(Number(name), { ppid, rssBytes });
  }
  return table;
}

const childrenOf = (root: number, table: ProcessTable): number[] =>
  [...table].filter(([, entry]) => entry.ppid === root).map(([pid]) => pid);

/** Resident bytes of `root` and everything under it. */
export function treeRssBytes(root: number, table: ProcessTable): number {
  let total = 0;
  const seen = new Set<number>();
  const queue = [root];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    total += table.get(pid)?.rssBytes ?? 0;
    queue.push(...childrenOf(pid, table));
  }
  return total;
}

/**
 * Folds each DIRECT child's whole subtree into `peaks` (pid → highest seen): one test worker each,
 * with everything its tests spawned. A contract test that compiles a scaffold runs a `tsc` of
 * 1.3 GB+ under its worker; counting the worker alone planned contract at a unit worker's cost and
 * a 10 GB cap was OOM-killed mid-step (2026-11-29).
 */
export function childPeaks(root: number, table: ProcessTable, peaks: Map<number, number>): void {
  for (const pid of childrenOf(root, table)) {
    peaks.set(pid, Math.max(peaks.get(pid) ?? 0, treeRssBytes(pid, table)));
  }
}

/**
 * Samples the resident set of `root` and its whole tree every `every` ms until `stop`, which
 * returns the highest total seen. A sum of RSS counts a page two processes share twice, so it can
 * read above the cgroup's own figure; it never reads below what was resident at a sample.
 */
export function watchTree(
  root: number = process.pid,
  every: number = 1000,
  read: () => ProcessTable = () => readProcessTable(),
  repeat: Repeat = unrefRepeat,
): () => number {
  let peak = 0;
  const sample = (): void => {
    peak = Math.max(peak, treeRssBytes(root, read()));
  };
  sample();
  const stop = repeat(sample, every);
  return () => {
    stop();
    return peak;
  };
}
