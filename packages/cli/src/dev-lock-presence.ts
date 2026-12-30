// Whether the `x dev` a lock names still runs where this process cannot see it: in a container over
// the same folder a pid means nothing here, so its live lock read as one a hard kill had left. Whoever
// has the dev lock, or supervises who has it, holds a shared flock(2) beside it. The kernel drops
// that with the process, in whatever namespace it runs, so nothing here is ever stale.

// why: flock needs a real descriptor, and Bun ships no descriptor-level file API.
import { closeSync, openSync } from 'node:fs';
// why: Bun names the host nowhere.
import { hostname } from 'node:os';
// why: Bun ships no path API.
import { basename, dirname, join } from 'node:path';
import { flockBinding } from './heavy-flock';
import { quoteArg } from './shell-quote';

const PRESENCE_FILE = 'dev.lock.held';
/** A probe has the file to itself for one syscall; a holder that met it asks again. */
const HOLD_TRIES = 20;
const HOLD_RETRY_MS = 5;

/** As the kernel has it, and safe to print: a lock is a file anybody may edit. */
const HOST = /^[\w.-]{1,255}$/;

export const readHost = (value: unknown): string | undefined =>
  typeof value === 'string' && HOST.test(value) ? value : undefined;

/** `{ host }` for a lock written here. */
export const lockedHost = (): { readonly host?: string } => {
  const host = readHost(hostname());
  return host === undefined ? {} : { host };
};

/** What this process holds, by state directory. */
const held = new Map<string, number>();

/** Held from the claim on. Where the lock cannot be taken, nobody elsewhere is told, as before. */
export async function holdPresence(stateDir: string): Promise<void> {
  if (held.has(stateDir)) return;
  const binding = await flockBinding();
  if (!binding.ok) return;
  let fd: number | undefined;
  try {
    fd = openSync(join(stateDir, PRESENCE_FILE), 'a');
    for (let tries = 0; tries < HOLD_TRIES; tries += 1) {
      if (binding.tryLock(fd, true)) {
        held.set(stateDir, fd);
        return;
      }
      await Bun.sleep(HOLD_RETRY_MS);
    }
  } catch {
    // A file system that cannot lock. The dev lock itself was claimed, and that one decides here.
  }
  if (fd !== undefined) closeSync(fd);
}

export function dropPresence(stateDir: string): void {
  const fd = held.get(stateDir);
  if (fd === undefined) return;
  held.delete(stateDir);
  closeSync(fd);
}

/**
 * Whether `lock` was written on another host and is still held there. Asked once its pid is no
 * running process of this one: a laptop's name changes with its network, and its pids do not.
 */
export async function heldElsewhere(
  stateDir: string,
  lock: { readonly host?: string },
): Promise<boolean> {
  if (lock.host === undefined || lock.host === hostname()) return false;
  const binding = await flockBinding();
  if (!binding.ok) return false;
  let fd: number | undefined;
  try {
    fd = openSync(join(stateDir, PRESENCE_FILE), 'r+');
    return !binding.tryLock(fd);
  } catch {
    // Never written (an older CLI's lock), or not to be locked: a pid that does not run decides.
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** `pid 26 on 9462493f340f (…)`, for a cause. */
export const whoElsewhere = (lock: { readonly pid: number; readonly host?: string }): string =>
  `pid ${String(lock.pid)} on ${lock.host ?? 'another host'} (a container or a machine this folder is shared with)`;

/** `x stop`, run where the holder is: a container's host name is its id unless it was given one. */
export function stopThereFix(lock: {
  readonly host?: string;
  readonly dir?: { readonly path: string };
}): string {
  const state = lock.dir?.path;
  const at =
    state !== undefined && basename(state) === '.x' ? `-w ${quoteArg(dirname(state))} ` : '';
  return `docker exec ${at}${quoteArg(lock.host ?? 'app')} bunx x stop --json   # where it runs: for another machine, x stop in this folder there`;
}
