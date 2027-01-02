// Nothing a short run started outlives its place. What finds it: the process group its command leads,
// where it leads one, and for whatever is in no such group the hold's path in its environment
// (`HEAVY_HOLD_ENV`), the hold's descriptor it inherited, or a parent found by one of these, now or at
// an earlier look. Only what dropped both and was left by its parent before any look is out of reach.
//
// Run as a program it is the WATCHER of one run (`verify-orphans.ts` is the gate's, and says why a
// process and not a signal handler): it reads a pipe the wrapper holds open, and one that closes means
// the wrapper is gone, with nobody left to keep the limit. One that is suspended is ended for it. It
// loads nothing but the listings.

// why: a process ends between two reads, and Bun reads no file synchronously.
import { existsSync, readFileSync } from 'node:fs';
import { fileWriters } from './file-writers';
import { HEAVY_HOLD_ENV } from './heavy-env';
import type { ProcessEnviron } from './process-listing';
import { procfsProcesses, psProcesses } from './process-listing';

/** To the whole process group `pid` leads. False once no process is left in it. */
export function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * The processes of one run that a look has found, by pid, each with what tells it from a later one of
 * the same number. The stop asks a parent to end first, and its child is then told by nothing else.
 */
export type SeenHolders = Map<number, string>;

/** What the system says of `pid`, from its parent on. Nothing for one that is over, reaped or not. */
function statOf(pid: number): readonly string[] | undefined {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    // The name in the second field may hold anything, a `)` too: the state is behind its last one.
    const [state = 'X', ...rest] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return /[ZX]/.test(state) ? undefined : rest;
  } catch {
    return undefined;
  }
}

/** When `pid` started, in ticks since the machine did. */
const startOf = (pid: number): string | undefined => statOf(pid)?.[18];

/** The process group each of `pids` is in, as far as the system says. */
async function groupsOf(pids: readonly number[]): Promise<ReadonlyMap<number, number>> {
  const read = pids.map((pid) => [pid, Number(statOf(pid)?.[1])] as const);
  const found = read.some(([, group]) => group > 0)
    ? read
    : (await psProcesses(['ps', '-o', 'pid=,pgid=', '-p', pids.join(',')])).map(
        ({ pid, environ }) => [pid, Number(environ)] as const,
      );
  return new Map(found.filter(([, group]) => group > 0));
}

/**
 * The run's processes: whose environment names `hold`, who has it open to write, whom `seen` has from
 * an earlier look, and their children. `seen` has all of them afterwards, and no longer those that are
 * gone: a run may start thousands, and each look would ask about every one again.
 */
export async function holdersOf(
  hold: string,
  seen: SeenHolders = new Map(),
): Promise<readonly number[]> {
  const marker = `${HEAVY_HOLD_ENV}=${hold}`;
  // Every parent, so an empty marker: a child without the environment is told by nothing else.
  const listed = await procfsProcesses('');
  const processes = listed ?? (await psProcesses());
  // `ps` gives its command and environment in one text, which does for a start time.
  const which = ({ pid, environ }: ProcessEnviron): string | undefined =>
    listed === undefined ? environ : startOf(pid);
  const found = new Set(
    processes.flatMap((one) =>
      one.environ.includes(marker) || (seen.has(one.pid) && seen.get(one.pid) === which(one))
        ? [one.pid]
        : [],
    ),
  );
  // One that is being killed refuses its environment before it is gone, and is in no listing then:
  // it was taken for ended, and the place given back, while it was still there.
  for (const [pid, start] of seen) {
    const now = startOf(pid);
    if (now === start) found.add(pid);
    // By proof alone: another has its number, or nobody. One that only cannot be read is asked again.
    else if (listed !== undefined && (now !== undefined || !existsSync(`/proc/${String(pid)}`)))
      seen.delete(pid);
  }
  for (const pid of await fileWriters(hold)) if (pid !== process.pid) found.add(pid);
  // The wrapper has the hold open itself. It and its watcher are no part of the run.
  for (let before = -1; before !== found.size; ) {
    before = found.size;
    for (const { pid, parent } of processes)
      if (parent !== undefined && found.has(parent)) found.add(pid);
  }
  for (const one of processes) {
    const start = found.has(one.pid) ? which(one) : undefined;
    if (start !== undefined) seen.set(one.pid, start);
  }
  return [...found];
}

/**
 * To each process of the run, once: to the group its command leads (`led`), where it leads one, to each
 * group another of them leads, and to whoever is in none of those alone. The group it was started from
 * is never signalled, for that holds others too. False once there is nobody left.
 */
export async function signalHolders(
  hold: string,
  signal: NodeJS.Signals | 0,
  seen?: SeenHolders,
  led?: number,
): Promise<boolean> {
  if (signal === 0) {
    return (led !== undefined && signalGroup(led, 0)) || (await holdersOf(hold, seen)).length > 0;
  }
  const inside = await holdersOf(hold, seen);
  const pids = new Set(inside);
  const groups = pids.size === 0 ? new Map<number, number>() : await groupsOf(inside);
  const whole = new Set(led === undefined ? [] : [led]);
  for (const pid of inside) {
    const group = groups.get(pid);
    if (group !== undefined && (group === led || pids.has(group))) whole.add(group);
    else signalOne(pid, signal);
  }
  let alive = inside.length > 0;
  for (const group of whole) alive = signalGroup(group, signal) || alive;
  return alive;
}

function signalOne(pid: number, signal: NodeJS.Signals | 0): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Gone between the listing and the signal, which is the outcome wanted.
  }
}

/**
 * Ends them with SIGKILL, and answers how many it found. One that leads a group is ended with all of
 * it: a child without the environment is found by nothing else once its leader is gone.
 */
export async function endHolders(hold: string, seen?: SeenHolders): Promise<number> {
  const inside = await holdersOf(hold, seen);
  for (const pid of inside) {
    signalGroup(pid, 'SIGKILL');
    signalOne(pid, 'SIGKILL');
  }
  return inside.length;
}

/**
 * Starts the watcher of `hold`; `over` ends it, and `lifeMs` whatever becomes of `over`. It is there
 * before the command is, so it answers what tells it the group the command leads, if it leads one.
 *
 * After `limitMs`, by its own clock, it ends this process too: one that is suspended (Ctrl-Z) keeps no
 * limit, and its place with it.
 */
export function watchHold(
  hold: string,
  over: AbortSignal,
  lifeMs: number,
  limitMs: number,
): (group: number) => void {
  try {
    // The running binary, never the `bun` on PATH: `over` kills this child, not a script around it.
    const watcher = Bun.spawn(
      [process.execPath, import.meta.path, hold, ...[process.pid, limitMs].map(String)],
      {
        // Not the caller's directory: its `bunfig.toml` may preload what a project needs, not this.
        cwd: import.meta.dir,
        // Its own session, so what ends the wrapper's whole process group does not end it.
        detached: true,
        stdio: ['pipe', 'ignore', 'ignore'],
        signal: over,
        timeout: lifeMs,
        killSignal: 'SIGKILL',
      },
    );
    watcher.unref();
    return (group) => {
      watcher.stdin.write(String(group));
      void watcher.stdin.flush();
    };
  } catch {
    // No process to be had: the run goes unwatched, and its wrapper still keeps the limit.
    return () => undefined;
  }
}

/** After the first pass, for a command the wrapper was forking as it died: it has no tag before exec. */
const SWEEPS_AT_MS = [0, 50, 500, 1_500];

/** The name `heavy-ledger.ts` gives a hold: anything less would match every reservation there is. */
const HOLD = /\/holds\/\d+-[0-9a-f-]{36}$/;

if (import.meta.main) {
  const [hold = '', wrapper, limitMs] = process.argv.slice(2);
  // By its own pid, and only while the pipe is open: once it is not, the number may be another's.
  const late =
    limitMs === undefined
      ? undefined
      : setTimeout(() => signalOne(Number(wrapper), 'SIGKILL'), Number(limitMs));
  const group = Number(await Bun.stdin.text());
  clearTimeout(late);
  if (HOLD.test(hold)) {
    // Once: a signal reaches all of a group, and later the number may be another's. Never 0 or 1,
    // which are this watcher's own group and every process there is.
    if (Number.isSafeInteger(group) && group > 1) signalGroup(group, 'SIGKILL');
    for (const wait of SWEEPS_AT_MS) {
      await Bun.sleep(wait);
      await endHolders(hold);
    }
  }
}
