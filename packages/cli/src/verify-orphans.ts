// Single responsibility: nothing a gate started outlives it, however it ended. A killed `x verify`
// left its e2e `bun test`, the app under it and the browser running, holding their memory and their
// place in the machine ledger until they finished on their own.
//
// A WATCHER process, not a signal handler: SIGKILL, the kernel's memory kill and a crash run none.
// The gate holds one end of a pipe and ends the watcher itself when the run is over. So a pipe that
// closes means the gate is gone, whatever ended it, and the watcher kills every process whose
// environment carries this run's id (`verify-tagged.ts`): never a name, a pattern, or a pid it kept.
//
// It costs a gate about 20 ms of CPU and 16 MB, so this file loads nothing but the process listing.
// Windows shows no process's environment, so a killed gate still leaves its children there.

import type { Runner } from './exec';
import { procfsProcesses, psProcesses } from './process-listing';
import { runPids, STEP_TAG_ENV } from './verify-tagged';

export interface GateWatch {
  /** `runner`, starting the watcher with the first process it starts. */
  readonly over: (runner: Runner) => Runner;
  /** The run is over: whatever it left running was left on purpose, and stays. */
  readonly done: () => void;
}

/** Starts the watcher; `over` ends it. */
export type StartWatcher = (runId: string, over: AbortSignal) => void;

const startWatcher: StartWatcher = (runId, over) => {
  if (process.platform === 'win32') return;
  try {
    // The running binary, never the `bun` on PATH: `done` kills this child, and behind a wrapper
    // script the watcher would outlive that and end what a green gate left on purpose.
    Bun.spawn([process.execPath, import.meta.path, runId], {
      // Not the app's directory: its `bunfig.toml` may preload what an app needs, not this.
      cwd: import.meta.dir,
      // Its own session: a Ctrl-C and `kill -9 -<group>` reach the gate's whole process group.
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      signal: over,
      killSignal: 'SIGKILL',
    }).unref();
  } catch {
    // No `bun` to run it with: the gate goes unwatched, as every gate was.
  }
};

export function watchGate(runId: string, start: StartWatcher = startWatcher): GateWatch {
  const over = new AbortController();
  let started = false;
  return {
    over: (runner) => (command, options) =>
      runner(command, {
        ...options,
        onSpawn: (pid) => {
          if (!started) {
            started = true;
            start(runId, over.signal);
          }
          options.onSpawn?.(pid);
        },
      }),
    done: () => over.abort(),
  };
}

/**
 * After the first pass, for what the listing missed: a process that was forking under it, and a
 * child the gate had forked as it died, which carries the tag only once it runs its program.
 */
const SWEEPS_AT_MS = [0, 50, 500, 1_500];

async function endRun(runId: string): Promise<void> {
  for (const wait of SWEEPS_AT_MS) {
    await Bun.sleep(wait);
    const processes = (await procfsProcesses(STEP_TAG_ENV)) ?? (await psProcesses());
    for (const pid of runPids(processes, runId)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone between the listing and the signal, which is the outcome wanted.
      }
    }
  }
}

if (import.meta.main) {
  const runId = process.argv[2] ?? '';
  await Bun.stdin.text();
  if (/^[0-9a-f]{8}$/.test(runId)) await endRun(runId);
}
