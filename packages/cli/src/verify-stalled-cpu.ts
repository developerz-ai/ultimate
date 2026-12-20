// The CPU a step's child trees have used, so the idle limit tells a silent child that is working
// (`tsc`, a failures-only `bun test` in an agent's shell) from one waiting on nothing. procfs on
// Linux, one bounded `ps` listing elsewhere; Windows reads none, and then the limit never stops.
// Every read is async: a synchronous /proc walk on the main loop is how a gate hangs (#1775).

import { PS_TIMEOUT_MS } from './process-listing';

/**
 * One process: its parent, the CPU it has used, and the CPU of the children it has reaped — user
 * plus system, in milliseconds. A child forked and reaped between two readings is never listed,
 * so `reapedMs` is the only trace of its work. `ps` reads no reaped count: 0 there.
 */
export type CpuEntry = {
  readonly parent: number;
  readonly cpuMs: number;
  readonly reapedMs: number;
};

/** Every process the platform lists, by pid. */
export type CpuTable = ReadonlyMap<number, CpuEntry>;

/** Reads the table; absent is a platform that exposes no process CPU. */
export type CpuReader = () => Promise<CpuTable | undefined>;

/** `/proc/<pid>/stat` counts in clock ticks; `USER_HZ` is 100 on every Linux ABI Bun ships for. */
const TICK_MS = 10;

/**
 * `stat` is `pid (comm) state ppid … utime stime cutime cstime …`: past the LAST `)` (comm may hold
 * one), the parent is the second field, utime/stime the twelfth and thirteenth, and the reaped
 * children's cutime/cstime the two after.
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
  const reapedUser = Number(fields[13]);
  const reapedSystem = Number(fields[14]);
  if (![parent, user, system, reapedUser, reapedSystem].every(Number.isSafeInteger)) {
    return undefined;
  }
  return {
    parent,
    cpuMs: (user + system) * TICK_MS,
    reapedMs: (reapedUser + reapedSystem) * TICK_MS,
  };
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
      table.set(Number(pid), { parent: Number(parent), cpuMs, reapedMs: 0 });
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
export function treeCpu(roots: readonly number[], table: CpuTable): Map<number, CpuEntry> {
  const wanted = new Set(roots);
  const found = new Map<number, CpuEntry>();
  for (const [pid, entry] of table) {
    const seen = new Set<number>();
    let at: number | undefined = pid;
    while (at !== undefined && !seen.has(at)) {
      if (wanted.has(at)) {
        found.set(pid, entry);
        break;
      }
      seen.add(at);
      at = table.get(at)?.parent;
    }
  }
  return found;
}

/**
 * CPU a tree used between two readings: each process's own growth (a process new in `now` counts
 * whole), plus each parent's growth in reaped CPU less what its children gone since had already
 * shown — a child seen alive and then reaped lands in its parent's count whole, and the part read
 * before is not counted twice. Floored per parent: a parent that reaped nothing for them (SIGCHLD
 * ignored) is credited nothing, never less.
 */
export function cpuSince(
  before: ReadonlyMap<number, CpuEntry>,
  now: ReadonlyMap<number, CpuEntry>,
): number {
  const shown = new Map<number, number>();
  for (const [pid, gone] of before) {
    if (now.has(pid)) continue;
    shown.set(gone.parent, (shown.get(gone.parent) ?? 0) + gone.cpuMs + gone.reapedMs);
  }
  let total = 0;
  for (const [pid, entry] of now) {
    const was = before.get(pid);
    total += Math.max(0, entry.cpuMs - (was?.cpuMs ?? 0));
    const reaped = entry.reapedMs - (was?.reapedMs ?? 0);
    total += Math.max(0, reaped - (shown.get(pid) ?? 0));
  }
  return total;
}
