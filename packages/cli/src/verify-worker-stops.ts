// Which `✗ <file> (worker crashed: SIGKILL)` lines a step's deadline caused. Bun prints the very
// same line for a worker the OOM killer took before the deadline, so only a line the run printed
// after the guard's FIRST signal, up to how many of its workers that kill found listed, is the
// guard's stop; any other stays the run's own crash, as bun printed it.

/**
 * What a `--parallel` coordinator prints for the file a killed worker was holding, in every
 * reporter mode — plain, GitHub Actions' `::group::`, and failures-only.
 */
const WORKER_STOP = /^\s*✗ (.+) \(worker crashed: SIGKILL\)$/;

/** The file a worker-stop line names, or `undefined` for any other line. */
export const workerStopPath = (line: string): string | undefined =>
  WORKER_STOP.exec(line.trimEnd())?.[1];

/** Bun's word for a worker killed before it had a file. It starts the next one, while files are left. */
const NO_FILE = /^(?:(?:warn|error): )?test worker \d+ exited during startup \(SIGKILL\)/;

/**
 * How many of the `stopped` workers bun said nothing of in `afterKill`. One was idle, or had not died
 * when bun was killed in its turn, and then the file it held is any that was printed. More said than
 * were stopped is a worker that had died by itself, and one of these may be missing behind it.
 */
export function unnamedStops(afterKill: string, stopped: number): number {
  const told = afterKill
    .split('\n')
    .filter((line) => workerStopPath(line) !== undefined || NO_FILE.test(line)).length;
  return stopped > 0 && told > stopped ? 1 : Math.max(0, stopped - told);
}

/**
 * The files the guard's own kill stopped: the worker-stop lines in `afterKill` (what the run
 * printed from the first signal on — a line printed while the process table was still being read
 * is not in it), at most `stopped` of them — the workers the kill found listed under this run. The
 * LAST ones: a worker that died on its own just before the kill is reaped, and reported, first.
 */
export function gateStops(afterKill: string, stopped: number): readonly string[] {
  if (stopped <= 0) return [];
  const paths = afterKill.split('\n').flatMap((line) => workerStopPath(line) ?? []);
  return paths.slice(-stopped);
}
