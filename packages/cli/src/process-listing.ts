// The process table a step's deadline sweeps: each process's pid, its start-time environment
// (where the step's tag lives) and its parent — procfs on Linux, one `ps` listing elsewhere.

import { elapsedClockMs } from './elapsed-clock';

/** One process and the environment it was started with, as the platform reports it. */
export interface ProcessEnviron {
  readonly pid: number;
  /** Whatever text holds `NAME=value` pairs — NUL-separated on Linux, space-separated from `ps`. */
  readonly environ: string;
  /**
   * Its parent's pid, read in the same listing — how a killed worker is tied to its own run. An
   * observation from before the signal, not proof the process was alive at it: a zombie already
   * lists no environment (so is never tagged), but a worker may still die between the listing and
   * the kill. That is why a stop also needs its crash line printed after the signal
   * (`verify-worker-stops.ts`).
   */
  readonly parent?: number;
}

/** This process's pid as `/proc` numbers it: the first field of its own `stat`. */
const procfsSelf = async (): Promise<number> =>
  Number.parseInt(await Bun.file('/proc/self/stat').text(), 10);

/** What `/proc` tells of one process, each time it is asked. */
export interface ProcfsEntry {
  /** Undefined for one that is gone or belongs to another user. */
  readonly environ: () => Promise<string | undefined>;
  /** Whether the kernel has finished loading its program: the environment is there from then on. */
  readonly isLoaded: () => Promise<boolean>;
  /** False for one that is over and for a kernel thread: neither will ever say more. */
  readonly hasProgram: () => Promise<boolean>;
}

const procfsText = (pid: number | string, file: string): Promise<string | undefined> =>
  Bun.file(`/proc/${String(pid)}/${file}`)
    .text()
    .catch(() => undefined);

/**
 * `stat` is `pid (comm) state ppid …`, and `comm` may hold spaces and parentheses, so the fields
 * are read past its LAST `)`: the first of them is the state.
 */
async function procfsStat(pid: number | string): Promise<readonly string[]> {
  const stat = (await procfsText(pid, 'stat')) ?? '';
  return stat
    .slice(stat.lastIndexOf(')') + 1)
    .trim()
    .split(' ');
}

/** `startcode`, field 26 of `stat`: 0 until the program is loaded, the last thing the kernel fills in. */
const START_CODE = 23;

export function procfsEntry(pid: number | string): ProcfsEntry {
  return {
    environ: () => procfsText(pid, 'environ'),
    isLoaded: async () => Number((await procfsStat(pid))[START_CODE] ?? 0) > 0,
    hasProgram: () => Bun.file(`/proc/${String(pid)}/exe`).exists(),
  };
}

/** Longer than a loaded machine keeps a program half started: 2 ms measured where nothing else ran. */
const STARTING_MS = 1_000;
const STARTING_POLL_MS = 2;

/**
 * The environment a process was started with. While the kernel loads a program it answers with an
 * empty one, though whoever started it already goes on: read then, a run's own process was nobody's,
 * and outlived the run. Its command line is no sign of the end: that is there a moment sooner.
 */
export async function environOf(
  entry: ProcfsEntry,
  startingMs: number = STARTING_MS,
): Promise<string | undefined> {
  let environ = await entry.environ();
  const until = elapsedClockMs() + startingMs;
  while (environ === '' && elapsedClockMs() < until) {
    const loaded = await entry.isLoaded();
    // Again, and after that question: the program may have been loaded between the two.
    environ = await entry.environ();
    // Loaded and still empty: it was started without any.
    if (loaded || environ !== '' || !(await entry.hasProgram())) break;
    await Bun.sleep(STARTING_POLL_MS);
  }
  return environ;
}

/** Linux: every process's start-time environment is a file. Unreadable ones are not ours. */
export async function procfsProcesses(
  /** Read the parent of a process whose environment holds this — the step's tag variable. */
  marker: string,
  selfPid: () => Promise<number> = procfsSelf,
): Promise<readonly ProcessEnviron[] | undefined> {
  if (!(await Bun.file('/proc/self/environ').exists())) return undefined;
  // A /proc of another pid namespace (`unshare --pid` without a mount of its own) lists other
  // numbers than `kill` takes: nothing in it is known to be ours. Not `undefined`: `ps` reads it too.
  if ((await selfPid()) !== process.pid) return [];
  const out: ProcessEnviron[] = [];
  for await (const entry of new Bun.Glob('[0-9]*').scan({ cwd: '/proc', onlyFiles: false })) {
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid)) continue;
    const environ = await environOf(procfsEntry(entry));
    if (environ === undefined) continue;
    // `stat` only for a process that may be the step's: one more read each, never one per process.
    const parent = environ.includes(marker) ? await procfsParent(entry) : undefined;
    out.push(parent === undefined ? { pid, environ } : { pid, environ, parent });
  }
  return out;
}

async function procfsParent(entry: string): Promise<number | undefined> {
  const parent = Number((await procfsStat(entry))[1]);
  return Number.isSafeInteger(parent) && parent > 0 ? parent : undefined;
}

/** One `ps` listing; past this the sweep answers what it has rather than outliving the step. */
export const PS_TIMEOUT_MS = 10_000;

const PS_LISTING: readonly string[] = ['ps', 'axeww', '-o', 'pid=,ppid=,command='];

/**
 * Elsewhere (macOS, BSD): `ps` in its BSD spelling — `e` prints each process's environment after
 * its command, `ww` never truncates it. The same spelling answers on Linux, which is where it is
 * tested; procfs is preferred there because it needs no process and no parsing.
 */
export async function psProcesses(
  argv: readonly string[] = PS_LISTING,
  timeoutMs: number = PS_TIMEOUT_MS,
): Promise<readonly ProcessEnviron[]> {
  try {
    const ps = Bun.spawn([...argv], {
      stdout: 'pipe',
      stderr: 'ignore',
      // The deadline's own sweep: a `ps` that hangs would hang the step it exists to end. SIGKILL,
      // never the default SIGTERM, which a wedged child may ignore and so outlive the bound.
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    const [text, code] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
    // A listing cut short by the timeout is NOT a smaller table: read as one, a tagged worker past
    // the cut is "nothing left to kill". Unreadable, exactly like a `ps` that never ran.
    if (code !== 0) return [];
    // `pid ppid command…` from the default listing; a caller's own may print `pid command…` only.
    const withParent = argv.join(' ').includes('ppid=');
    return text.split('\n').flatMap((line) => {
      const match = (withParent ? /^\s*(\d+)\s+(\d+)\s+(.*)$/ : /^\s*(\d+)\s+()(.*)$/).exec(line);
      if (match === null) return [];
      const pid = Number(match[1]);
      const environ = match[3] ?? '';
      return match[2] === '' ? [{ pid, environ }] : [{ pid, environ, parent: Number(match[2]) }];
    });
  } catch {
    return [];
  }
}
