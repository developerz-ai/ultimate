// Which `✗ <file> (worker crashed: SIGKILL)` lines a step's deadline caused. Bun prints the very
// same line for a worker the OOM killer took before the deadline, so only a line the run printed
// AFTER the guard killed its workers, up to how many of its workers that kill found alive, is the
// guard's stop; any other stays the run's own crash, as bun printed it.

/**
 * What a `--parallel` coordinator prints for the file a killed worker was holding, in every
 * reporter mode — plain, GitHub Actions' `::group::`, and failures-only.
 */
const WORKER_STOP = /^\s*✗ (.+) \(worker crashed: SIGKILL\)$/;

/** The file a worker-stop line names, or `undefined` for any other line. */
export const workerStopPath = (line: string): string | undefined =>
  WORKER_STOP.exec(line.trimEnd())?.[1];

/**
 * The files the guard's own kill stopped: the worker-stop lines in `afterKill` (what the run
 * printed once its workers were signalled), at most `stopped` of them — the workers the kill found
 * alive under this run. The LAST ones: a worker that died on its own just before the kill is
 * reported first.
 */
export function gateStops(afterKill: string, stopped: number): readonly string[] {
  if (stopped <= 0) return [];
  const paths = afterKill.split('\n').flatMap((line) => workerStopPath(line) ?? []);
  return paths.slice(-stopped);
}
