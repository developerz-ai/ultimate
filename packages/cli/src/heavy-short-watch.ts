// Nothing a short run started outlives its place. What finds it: the process group its command leads,
// where it leads one, and for whatever is in no such group the hold's path in its environment
// (`HEAVY_HOLD_ENV`), the hold's descriptor it inherited, or a parent found by one of these. Only what
// dropped both and was left by its parent is out of reach.
//
// Run as a program it is the WATCHER of one run (`verify-orphans.ts` is the gate's, and says why a
// process and not a signal handler): it reads a pipe the wrapper holds open, and one that closes means
// the wrapper is gone, with nobody left to keep the limit. It loads nothing but the listings.

import { fileWriters } from './file-writers';
import { HEAVY_HOLD_ENV } from './heavy-env';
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

/** The run's processes: whose environment names `hold`, who has it open to write, and their children. */
export async function holdersOf(hold: string): Promise<readonly number[]> {
  const marker = `${HEAVY_HOLD_ENV}=${hold}`;
  // Every parent, so an empty marker: a child without the environment is told by nothing else.
  const processes = (await procfsProcesses('')) ?? (await psProcesses());
  const found = new Set(
    processes.flatMap((one) => (one.environ.includes(marker) ? [one.pid] : [])),
  );
  for (const pid of await fileWriters(hold)) if (pid !== process.pid) found.add(pid);
  // The wrapper has the hold open itself. It and its watcher are no part of the run.
  for (let before = -1; before !== found.size; ) {
    before = found.size;
    for (const { pid, parent } of processes)
      if (parent !== undefined && found.has(parent)) found.add(pid);
  }
  return [...found];
}

/** To each of them alone. False once there is none. */
export async function signalHolders(hold: string, signal: NodeJS.Signals | 0): Promise<boolean> {
  const inside = await holdersOf(hold);
  for (const pid of inside) signalOne(pid, signal);
  return inside.length > 0;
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
export async function endHolders(hold: string): Promise<number> {
  const inside = await holdersOf(hold);
  for (const pid of inside) {
    signalGroup(pid, 'SIGKILL');
    signalOne(pid, 'SIGKILL');
  }
  return inside.length;
}

/**
 * Starts the watcher of `hold`; `over` ends it, and `lifeMs` whatever becomes of `over`. It is there
 * before the command is, so it answers what tells it the group the command leads, if it leads one.
 */
export function watchHold(
  hold: string,
  over: AbortSignal,
  lifeMs: number,
): (group: number) => void {
  try {
    // The running binary, never the `bun` on PATH: `over` kills this child, not a script around it.
    const watcher = Bun.spawn([process.execPath, import.meta.path, hold], {
      // Not the caller's directory: its `bunfig.toml` may preload what a project needs, not this.
      cwd: import.meta.dir,
      // Its own session, so what ends the wrapper's whole process group does not end it.
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      signal: over,
      timeout: lifeMs,
      killSignal: 'SIGKILL',
    });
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
  const hold = process.argv[2] ?? '';
  const group = Number(await Bun.stdin.text());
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
