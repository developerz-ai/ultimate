// Whose a throwaway profile is, and the removal of those whose owner is gone. A worker killed
// outright (out of memory, `kill -9`) closes nothing: its Chrome ends with the pipe, and the profile
// stayed in the temp root for good, with the cookies of the session it was logged in to.

// why: Bun exposes no lstat, readdir, recursive-remove or no-follow open primitive.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
// why: Bun exposes no hostname().
import { hostname } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { pidNumbering } from '@ultimat3/core/adapter';

export const PROFILE_PREFIX = 'x-e2e-chrome-';

/** Beside Chrome's own files, which name no owner once it exited: it removes its lock as it goes. */
const OWNER_FILE = 'ultimate-owner';

/** A host name and a number: anything longer was not written here. */
const OWNER_BYTES = 512;

/**
 * Where a pid means something (core's `pidNumbering`), behind the host's name. A container on the
 * host's network has the host's name, and by the name alone each took the other's live profile for
 * one whose owner is gone. No namespaces (macOS, Windows): the name alone, and a profile of before
 * the machine was started again is still one to remove. Spelled as 33.5 spelled it: in other words, a
 * profile it left would be nobody's, and stay.
 */
const numberedHere = (): string => {
  const at = pidNumbering();
  return at?.namespace === undefined
    ? hostname()
    : `${hostname()}/${at.boot}/pid:[${at.namespace}]`;
};

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM is a process of somebody else's: running all the same.
    return (error as { readonly code?: unknown }).code !== 'ESRCH';
  }
};

/** Or no profile at all: one that names no owner is removed by nobody, ever. */
export function claimProfile(path: string): void {
  try {
    writeFileSync(join(path, OWNER_FILE), `${numberedHere()}\n${String(process.pid)}\n`);
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
}

/**
 * The temp root is everybody's, so what is under the name may be anything: a pipe held the launch
 * for as long as nobody wrote into it. Opened without waiting and without following, and read only
 * when it is a file.
 */
function ownerOf(path: string): string {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  // Windows has neither flag, nor a pipe that lives in a directory.
  const file = openSync(join(path, OWNER_FILE), O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(file).isFile()) return '';
    const bytes = new Uint8Array(OWNER_BYTES);
    return new TextDecoder().decode(bytes.subarray(0, readSync(file, bytes, 0, OWNER_BYTES, 0)));
  } finally {
    closeSync(file);
  }
}

/**
 * Where it was numbered is asked first: two containers on one volume have the same process ids. A record
 * with no end to its last line was cut off, and what there is of the number may be a dead process'.
 */
function abandoned(path: string): boolean {
  const [host, pid, end] = ownerOf(path).split('\n');
  if (end === undefined) return false;
  const owner = Number(pid);
  return host === numberedHere() && Number.isInteger(owner) && owner > 0 && !running(owner);
}

/**
 * At every launch: a worker that lives on is the one to remove what a peer left since. Best effort,
 * name by name: a profile that will not go, or that names no owner, is left alone.
 *
 * A limit: only what was numbered here (`numberedHere`). A container killed and restarted on the same
 * files has a new PID namespace, and a rebooted host a new boot id, so the profiles of before match
 * nobody and stay, cookies included. Their age says nothing: another container may be using one.
 */
export function sweepProfiles(root: string): void {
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
