// Which test files run at this moment, for `machine-beat.ts`: Bun names a file when it is over, and
// nowhere which one a worker is at. Each worker leaves the path of its file under its own pid, in a
// directory held in memory where there is one, so that a disk that stands still holds no test here.

// why: Bun has no synchronous file I/O, and a preload writes before the first test of its file.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';

/** The directory of a run that somebody watches; unset, no worker writes anything. */
export const RUNNING_FILES_ENV = 'ULTIMATE_RUNNING_FILES';

const IN_MEMORY = '/dev/shm';

/** A new directory for one run's files, and the remove for when the run is over. */
export function runningFilesDir(): { readonly path: string; readonly remove: () => void } {
  const root = existsSync(IN_MEMORY) ? IN_MEMORY : tmpdir();
  const path = mkdtempSync(join(root, 'running-test-files-'));
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

/** Says that this process runs `file` from now on, to a run that is watched. */
export function sayRunning(file: string, dir: string | undefined): void {
  // Gone when the run was stopped and a worker outlived it.
  if (dir === undefined || !existsSync(dir)) return;
  writeFileSync(join(dir, String(process.pid)), file);
}

const alive = (pid: string): boolean => {
  try {
    return process.kill(Number(pid), 0);
  } catch {
    return false;
  }
};

/** The file each living worker is at, those below `root` and as seen from there. */
export const runningFiles = (dir: string, root: string): readonly string[] =>
  readdirSync(dir)
    .filter(alive)
    .map((pid) => readFileSync(join(dir, pid), 'utf8'))
    .filter((file) => file.startsWith(root))
    .map((file) => file.slice(root.length + 1).replaceAll('\\', '/'));
