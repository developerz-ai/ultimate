// The CPU a step's child trees have used, so the idle limit tells a silent child that is working
// (`tsc`, a failures-only `bun test` in an agent's shell) from one waiting on nothing. procfs on
// Linux, one bounded `ps` listing elsewhere; Windows reads none, and then the limit never stops.
// Every read is async: a synchronous /proc walk on the main loop is how a gate hangs (#1775).

import { PS_TIMEOUT_MS } from './process-listing';

/** One process: its parent and the CPU it has used, user plus system, in milliseconds. */
export type CpuEntry = { readonly parent: number; readonly cpuMs: number };

/** Every process the platform lists, by pid. */
export type CpuTable = ReadonlyMap<number, CpuEntry>;

/** Reads the table; absent is a platform that exposes no process CPU. */
export type CpuReader = () => Promise<CpuTable | undefined>;

/** `/proc/<pid>/stat` counts in clock ticks; `USER_HZ` is 100 on every Linux ABI Bun ships for. */
const TICK_MS = 10;

/**
 * `stat` is `pid (comm) state ppid … utime stime …`: past the LAST `)` (comm may hold one), the
 * parent is the second field and utime/stime the twelfth and thirteenth.
 */
export function parseProcStat(stat: string): CpuEntry | undefined {
  const close = stat.lastIndexOf(')');
  if (close < 0) return undefined;
  const fields = stat
    .slice(close + 1)
    .trim()
    .split(' ');
  const parent = Number(fields[1]);
  const user = Number(fields[11]);
  const system = Number(fields[12]);
  if (![parent, user, system].every(Number.isSafeInteger)) return undefined;
  return { parent, cpuMs: (user + system) * TICK_MS };
}

/** `ps`'s `time`: `[[dd-]hh:]mm:ss[.cc]`, as both GNU and BSD print it. */
export function parsePsTime(text: string): number | undefined {
  const [days, clock] = text.includes('-') ? text.split('-', 2) : ['0', text];
  const parts = (clock ?? '').split(':').map(Number);
  if (parts.length === 0 || parts.length > 3 || !parts.every(Number.isFinite)) return undefined;
  const seconds = parts.reduce((sum, part) => sum * 60 + part, 0) + Number(days) * 86_400;
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined;
}

async function procfsTable(): Promise<CpuTable> {
  const table = new Map<number, CpuEntry>();
  for await (const entry of new Bun.Glob('[0-9]*').scan({ cwd: '/proc', onlyFiles: false })) {
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid)) continue;
    // An exited process between the listing and the read is simply not in the table.
    const stat = await Bun.file(`/proc/${entry}/stat`)
      .text()
      .catch(() => '');
    const parsed = parseProcStat(stat);
    if (parsed !== undefined) table.set(pid, parsed);
  }
  return table;
}

async function psTable(): Promise<CpuTable | undefined> {
  try {
    const ps = Bun.spawn(['ps', '-A', '-o', 'pid=,ppid=,time='], {
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: PS_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    const text = await new Response(ps.stdout).text();
    if ((await ps.exited) !== 0) return undefined;
    const table = new Map<number, CpuEntry>();
    for (const line of text.split('\n')) {
      const [pid, parent, time] = line.trim().split(/\s+/);
      const cpuMs = parsePsTime(time ?? '');
      if (cpuMs === undefined || !Number.isSafeInteger(Number(pid))) continue;
      table.set(Number(pid), { parent: Number(parent), cpuMs });
    }
    return table;
  } catch {
    return undefined;
  }
}

/** This platform's reader: procfs where there is one, `ps` where there is not, none on Windows. */
export const readCpuTable: CpuReader = async () => {
  if (process.platform === 'win32') return undefined;
  if (await Bun.file('/proc/self/stat').exists()) return procfsTable();
  return psTable();
};

/** Each process under one of `roots` (the roots included), with the CPU it has used. */
export function treeCpu(roots: readonly number[], table: CpuTable): Map<number, number> {
  const wanted = new Set(roots);
  const found = new Map<number, number>();
  for (const [pid, entry] of table) {
    const seen = new Set<number>();
    let at: number | undefined = pid;
    while (at !== undefined && !seen.has(at)) {
      if (wanted.has(at)) {
        found.set(pid, entry.cpuMs);
        break;
      }
      seen.add(at);
      at = table.get(at)?.parent;
    }
  }
  return found;
}

/** CPU used between two readings of a tree: a process new in `now` counts whole. */
export const cpuSince = (before: ReadonlyMap<number, number>, now: ReadonlyMap<number, number>) =>
  [...now].reduce((sum, [pid, ms]) => sum + Math.max(0, ms - (before.get(pid) ?? 0)), 0);
