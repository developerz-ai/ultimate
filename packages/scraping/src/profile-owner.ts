// Whose a throwaway profile is, and the removal of those whose owner is gone. A worker killed
// outright (out of memory, `kill -9`) closes nothing: its Chrome ends with the pipe, and the profile
// stayed in the temp root for good, with the cookies of the session it was logged in to.

// why: Bun exposes no lstat, readdir or recursive-remove primitive.
import { lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no hostname().
import { hostname } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';

export const PROFILE_PREFIX = 'x-e2e-chrome-';

/** Beside Chrome's own files, which name no owner once it exited: it removes its lock as it goes. */
const OWNER_FILE = 'ultimate-owner';

/** Roots already swept by this process: a temp root can hold thousands of names, and one look is enough. */
const swept = new Set<string>();

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM is a process of somebody else's: running all the same.
    return (error as { readonly code?: unknown }).code !== 'ESRCH';
  }
};

export function claimProfile(path: string): void {
  writeFileSync(join(path, OWNER_FILE), `${hostname()}\n${String(process.pid)}\n`);
}

/** The machine is asked first: two containers on one volume have the same process ids. */
function abandoned(path: string): boolean {
  const [host, pid] = readFileSync(join(path, OWNER_FILE), 'utf8').split('\n');
  const owner = Number(pid);
  return host === hostname() && Number.isInteger(owner) && owner > 0 && !running(owner);
}

/** Best effort, name by name: a profile that will not go, or that names no owner, is left alone. */
export function sweepProfiles(root: string): void {
  if (swept.has(root)) return;
  swept.add(root);
  let names: readonly string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(PROFILE_PREFIX)) continue;
    const path = join(root, name);
    try {
      if (lstatSync(path).isDirectory() && abandoned(path)) {
        rmSync(path, { recursive: true, force: true });
      }
    } catch {
      // No owner file (a launch of an older release), or another process swept it first.
    }
  }
}
