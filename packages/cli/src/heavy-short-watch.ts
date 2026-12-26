// Nothing a short run started outlives its place: every process it started carries the hold's path in
// its environment (`HEAVY_HOLD_ENV`), so they are found by that and never by a name or a kept pid.
//
// Run as a program it is the WATCHER of one run (`verify-orphans.ts` is the gate's, and says why a
// process and not a signal handler): it reads a pipe the wrapper holds open, and one that closes means
// the wrapper is gone, with nobody left to keep the limit. It loads nothing but the process listing.

import { HEAVY_HOLD_ENV } from './heavy-env';
import { procfsProcesses, psProcesses } from './process-listing';

/** The processes that run inside `hold`. */
export async function holdersOf(hold: string): Promise<readonly number[]> {
  const marker = `${HEAVY_HOLD_ENV}=${hold}`;
  const processes = (await procfsProcesses(marker)) ?? (await psProcesses());
  return processes.filter((one) => one.environ.includes(marker)).map((one) => one.pid);
}

/** Ends them with SIGKILL, and answers how many it found. */
export async function endHolders(hold: string): Promise<number> {
  const inside = await holdersOf(hold);
  for (const pid of inside) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone between the listing and the signal, which is the outcome wanted.
    }
  }
  return inside.length;
}

/** Starts the watcher of `hold`; `over` ends it, and `lifeMs` whatever becomes of `over`. */
export function watchHold(hold: string, over: AbortSignal, lifeMs: number): void {
  try {
    // The running binary, never the `bun` on PATH: `over` kills this child, not a script around it.
    Bun.spawn([process.execPath, import.meta.path, hold], {
      // Not the caller's directory: its `bunfig.toml` may preload what a project needs, not this.
      cwd: import.meta.dir,
      // Its own session, so what ends the wrapper's whole process group does not end it.
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      signal: over,
      timeout: lifeMs,
      killSignal: 'SIGKILL',
    }).unref();
  } catch {
    // No process to be had: the run goes unwatched, and its wrapper still keeps the limit.
  }
}

/** After the first pass, for a command the wrapper was forking as it died: it has no tag before exec. */
const SWEEPS_AT_MS = [0, 50, 500, 1_500];

/** The name `heavy-ledger.ts` gives a hold: anything less would match every reservation there is. */
const HOLD = /\/holds\/\d+-[0-9a-f-]{36}$/;

if (import.meta.main) {
  const hold = process.argv[2] ?? '';
  await Bun.stdin.text();
  if (HOLD.test(hold)) {
    for (const wait of SWEEPS_AT_MS) {
      await Bun.sleep(wait);
      await endHolders(hold);
    }
  }
}
