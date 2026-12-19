// One test process, one storage folder, gone when the run is. Tests write real bytes to a local
// disk, and on a shared directory nothing ever removed them: one adopter held 14 GB of test uploads.
// The preload claims `.x/test-storage/run-<pid>`, publishes it as `ULTIMATE_TEST_STORAGE_ROOT` for
// the app's test disk, removes it after the run's last file, and sweeps folders of dead runs.

// why: Bun has no directory listing and no recursive remove.
import { readdirSync, rmSync } from 'node:fs';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { appStatePath } from '@ultimat3/core';

/** Read by an app's test disk: `localDriver({ root: Bun.env.ULTIMATE_TEST_STORAGE_ROOT ?? … })`. */
export const TEST_STORAGE_ROOT_ENV = 'ULTIMATE_TEST_STORAGE_ROOT';
/** Under the app's `.x/`, which every scaffold ignores and no dev disk lives in. */
export const TEST_STORAGE_BASE = join('.x', 'test-storage');
const TEST_STORAGE_DIR = 'test-storage';

const RUN = /^run-(\d+)$/;

/** Signal 0 asks without delivering; EPERM is a live process another user owns. */
const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 'EPERM';
  }
};

/**
 * Removes every `run-<pid>` under `base` whose process is gone; answers what it removed. A killed
 * worker (the gate's deadline SIGKILLs a stalled `bun test`) reaches no cleanup of its own.
 */
export function sweepDeadTestStorage(
  base: string,
  alive: (pid: number) => boolean = pidAlive,
): readonly string[] {
  let names: readonly string[];
  try {
    names = readdirSync(base);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const pid = RUN.exec(name)?.[1];
    if (pid === undefined || alive(Number(pid))) continue;
    const path = join(base, name);
    rmSync(path, { recursive: true, force: true });
    removed.push(path);
  }
  return removed;
}

export interface TestStorageClaim {
  readonly root: string;
  /** False when a parent test process published the root: the parent removes it, not this one. */
  readonly owned: boolean;
}

export interface TestStorageOptions {
  readonly env?: Record<string, string | undefined>;
  readonly cwd?: string;
  readonly pid?: number;
  readonly alive?: (pid: number) => boolean;
}

/**
 * Points this process, and every child it spawns, at its own run folder — unless one is already
 * published. Not created here: a disk makes its root on first write, so a run that stores nothing
 * leaves nothing. A recycled pid's leftover folder is removed first.
 */
export function claimTestStorageRoot(options: TestStorageOptions = {}): TestStorageClaim {
  const env = options.env ?? process.env;
  const inherited = env[TEST_STORAGE_ROOT_ENV];
  if (inherited !== undefined && inherited !== '') return { root: inherited, owned: false };
  // The APP ROOT's `.x/`, whichever folder the run started in: a run killed from a subdirectory
  // left its folder where the next run from the root never swept it.
  const base = appStatePath(options.cwd ?? process.cwd(), TEST_STORAGE_DIR);
  sweepDeadTestStorage(base, options.alive);
  const root = join(base, `run-${String(options.pid ?? process.pid)}`);
  rmSync(root, { recursive: true, force: true });
  env[TEST_STORAGE_ROOT_ENV] = root;
  return { root, owned: true };
}

/** Removes the run folder this process owns. Idempotent; a borrowed root is left to its owner. */
export function releaseTestStorageRoot(claim: TestStorageClaim): void {
  if (claim.owned) rmSync(claim.root, { recursive: true, force: true });
}
