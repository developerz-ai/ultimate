// Process-tree RSS for the gate: the existing root/child peak helpers plus labelled samples that
// attribute that peak to phases and overlapping worker pools. Sampling stays Linux /proc only.

// why: Bun ships no /proc reader or unref'd interval primitive; sampling must not hold the gate open.
import { readdirSync, readFileSync } from 'node:fs';
import { setInterval } from 'node:timers';

/** One parsed /proc/<pid>/stat line: enough to resolve the parent chain. */
export type ProcEntry = {
  readonly pid: number;
  readonly ppid: number;
  readonly rssKb: number;
};

/** The process table a memory reading is taken from. */
export type ProcessTable = ReadonlyMap<number, ProcEntry>;

/** A cancellable timer: returns true when it was still live. */
export type Repeat = (fn: () => void, ms: number) => () => boolean;

/** Timer without an event-loop reference, so sampling never holds the gate open. */
export const unrefRepeat: Repeat = (fn, ms) => {
  const timer = setInterval(fn, ms);
  timer.unref();
  let live = true;
  return () => {
    if (!live) return false;
    live = false;
    clearInterval(timer);
    return true;
  };
};

/**
 * Read /proc without throwing when a process exits between listing and reading it. Sampling runs
 * on an unref'd timer over a live system, so every listed PID is a candidate to have vanished.
 */
const readProc = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    // Missing /proc, permissions and processes exiting mid-sample all mean no reading.
    return undefined;
  }
};

/** Read the RSS and parent of every process /proc exposes; an exited process is simply absent. */
export function readProcessTable(
  read: (path: string) => string | undefined = readProc,
  list: () => readonly string[] = () => readdirSync('/proc'),
): ProcessTable {
  const procs = new Map<number, ProcEntry>();
  let entries: readonly string[];
  try {
    entries = list();
  } catch {
    return procs;
  }
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    const stat = read(`/proc/${pid}/stat`);
    if (stat === undefined) continue;
    // `comm` is parenthesised and may contain spaces or `)`; the parent starts after its last ')'.
    const close = stat.lastIndexOf(')');
    if (close < 0) continue;
    const fields = stat.slice(close + 2).split(' ');
    const ppid = Number(fields[1]);
    if (!Number.isInteger(ppid)) continue;
    const status = read(`/proc/${pid}/status`);
    const match = status?.match(/^VmRSS:\s+(\d+) kB/m);
    if (match) procs.set(Number(pid), { pid: Number(pid), ppid, rssKb: Number(match[1]) });
  }
  return procs;
}

/** Resident bytes of a root and every descendant, or undefined when the root has exited. */
export function treeRssBytes(pid: number, table: ProcessTable): number | undefined {
  if (!table.has(pid)) return undefined;
  let total = 0;
  for (const proc of table.values()) {
    let at: number | undefined = proc.pid;
    const seen = new Set<number>();
    while (at !== undefined && !seen.has(at)) {
      if (at === pid) {
        total += proc.rssKb * 1024;
        break;
      }
      seen.add(at);
      at = table.get(at)?.ppid;
    }
  }
  return total;
}

/** Each direct child's peak including its descendants, kept even when the child later exits. */
export function childPeaks(
  pid: number,
  table: ProcessTable,
  peaks: Map<number, number>,
): Map<number, number> {
  if (!table.has(pid)) return peaks;
  for (const [child, proc] of table) {
    if (proc.ppid !== pid) continue;
    const bytes = treeRssBytes(child, table);
    if (bytes !== undefined) peaks.set(child, Math.max(peaks.get(child) ?? 0, bytes));
  }
  return peaks;
}

/** Sample a root's process tree on an interval; stop() yields the whole-tree peak in bytes. */
export function watchTree(
  pid: number,
  every: number,
  table: () => ProcessTable = () => readProcessTable(),
  repeat: Repeat = unrefRepeat,
): () => number | undefined {
  let peak: number | undefined;
  const timer = repeat(() => {
    const bytes = treeRssBytes(pid, table());
    if (bytes !== undefined) peak = Math.max(peak ?? 0, bytes);
  }, every);
  return () => {
    timer();
    return peak;
  };
}

/** RSS partition at one sampled instant. Every descendant belongs to at most one pool. */
export interface PeakAttribution {
  readonly peakBytes: number;
  readonly at: number;
  readonly phases: readonly string[];
  readonly pools: readonly { readonly label: string; readonly bytes: number }[];
  readonly parentBytes: number;
  readonly unknownBytes: number;
}

/** Recognise worker entry points, not arbitrary arguments mentioning a suite or a build. */
export function workerPool(command: string): string | undefined {
  const [executable, first, second] = command.split('\0');
  const binary = executable?.split('/').at(-1);
  if (binary === 'tsc' || /\/(?:bin\/tsc|(?:_?tsc)\.js)$/.test(first ?? '')) return 'compiler';
  if (binary !== 'bun' && binary !== 'bun-debug') return undefined;
  if (first === 'test') return 'workers';
  const script = first === 'run' ? second : first;
  if (script?.endsWith('scripts/reference-app-gate.ts')) return 'app gates';
  if (script === 'build' || (script === 'x' && second === 'build')) return 'bundler';
  return undefined;
}

interface SampleOptions {
  readonly phases: () => readonly string[];
  readonly now?: () => number;
  readonly table?: () => ProcessTable;
  readonly repeat?: Repeat;
  readonly pool?: (pid: number) => string | undefined;
}

export function watchTreeLabelled(pid: number, every: number, options: SampleOptions) {
  let peak: PeakAttribution | undefined;
  const pool = options.pool ?? ((id) => workerPool(readProc(`/proc/${id}/cmdline`) ?? ''));
  const sample = (table: ProcessTable): void => {
    const total = treeRssBytes(pid, table);
    const root = table.get(pid);
    if (!root || total === undefined || (peak && total <= peak.peakBytes)) return;
    const at = (options.now ?? Date.now)();
    const phases = [...options.phases()];
    const children = new Map<number, ProcEntry[]>();
    for (const proc of table.values()) {
      const siblings = children.get(proc.ppid);
      if (siblings) siblings.push(proc);
      else children.set(proc.ppid, [proc]);
    }
    const sums = new Map<string, number>();
    const seen = new Set([pid]);
    let unknownBytes = 0;
    const visit = (parent: number, inherited?: string): void => {
      for (const child of children.get(parent) ?? []) {
        if (seen.has(child.pid)) continue;
        seen.add(child.pid);
        const label = pool(child.pid) ?? inherited;
        const bytes = child.rssKb * 1024;
        if (label === undefined) unknownBytes += bytes;
        else sums.set(label, (sums.get(label) ?? 0) + bytes);
        visit(child.pid, label);
      }
    };
    visit(pid);
    const pools = [...sums].map(([label, bytes]) => ({ label, bytes }));
    pools.sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label));
    peak = { peakBytes: total, at, phases, pools, parentBytes: root.rssKb * 1024, unknownBytes };
  };
  const tick = (): void => sample((options.table ?? readProcessTable)());
  const stop = (options.repeat ?? unrefRepeat)(tick, every);
  return { sample, stop, peak: () => peak };
}
