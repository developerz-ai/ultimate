// Whether the `x dev` a lock names still runs where this process cannot see it: in a container over
// the same folder a pid means nothing here, so its live lock read as one a hard kill had left. Whoever
// has the dev lock, or supervises who has it, holds a shared flock(2) beside it. The kernel drops
// that with the process, in whatever namespace it runs, so nothing here is ever stale.

// why: flock needs a real descriptor, and Bun ships no descriptor-level file API; it reads no link
// and answers '' for a file of /proc, which says it is empty.
import { closeSync, openSync, readFileSync, readlinkSync } from 'node:fs';
// why: Bun names the host nowhere.
import { hostname } from 'node:os';
// why: Bun ships no path API.
import { basename, dirname, join } from 'node:path';
import { DevClaimBusyError } from './dev-lock-errors';
import { flockBinding } from './heavy-flock';
import { quoteArg } from './shell-quote';

const PRESENCE_FILE = 'dev.lock.held';
/** Locked by whoever is claiming, judging or clearing the dev lock right now. */
const CLAIM_FILE = 'dev.lock.claim';
/** Far past what a claim takes: only a process stopped in the middle of one is waited out. */
const CLAIM_TRIES = 400;
const CLAIM_RETRY_MS = 5;
/** A probe has the file to itself for one syscall; a holder that met it asks again. */
const HOLD_TRIES = 20;
const HOLD_RETRY_MS = 5;

/** As the kernel has it, and safe to print: a lock is a file anybody may edit. */
const HOST = /^[\w.-]{1,255}$/;

export const readHost = (value: unknown): string | undefined =>
  typeof value === 'string' && HOST.test(value) ? value : undefined;

/** Where a lock was written: whose numbering its pids are in, and how to reach it from outside. */
export interface LockedHost {
  readonly host?: string;
  /** The PID namespace: containers may share one host name, the machine's own included. */
  readonly pidns?: string;
  /** The container's id, where it is one: `docker exec` takes no host name. */
  readonly container?: string;
}

const matched = (value: unknown, shape: RegExp): string | undefined =>
  typeof value === 'string' ? shape.exec(value)?.[1] : undefined;

/** `readHost` for all three. */
export const readLockedHost = (value: Partial<Record<keyof LockedHost, unknown>>): LockedHost => {
  const host = readHost(value.host);
  const pidns = matched(value.pidns, /^(\d{1,20})$/);
  const container = matched(value.container, /^([0-9a-f]{12,64})$/);
  return {
    ...(host === undefined ? {} : { host }),
    ...(pidns === undefined ? {} : { pidns }),
    ...(container === undefined ? {} : { container }),
  };
};

const orUndefined = (read: () => string): string | undefined => {
  try {
    return read();
  } catch {
    // No /proc (macOS, Windows): one numbering a machine there, and its name tells it.
    return undefined;
  }
};

/**
 * The container a mount table belongs to: the runtime mounts `/etc/hostname` out of a folder named
 * by the id. No other line is asked: the machine's own table lists the containers it runs.
 */
export const containerOf = (mountinfo: string): string | undefined =>
  matched(mountinfo, /containers\/([0-9a-f]{12})[0-9a-f]{52}\/\S* \/etc\/hostname /);

/** For a lock written here. */
export const lockedHost = (): LockedHost =>
  readLockedHost({
    host: hostname(),
    pidns: matched(
      orUndefined(() => readlinkSync('/proc/self/ns/pid')),
      /^pid:\[(\d+)\]$/,
    ),
    container: containerOf(orUndefined(() => readFileSync('/proc/self/mountinfo', 'utf8')) ?? ''),
  });

/**
 * Whether a pid in `lock` is one of this process's numbering: asked before any of them is looked up,
 * compared with this process's own or signalled. The namespace alone says it, as a laptop's name
 * changes with its network while its pids do not. A lock from before either was written says neither,
 * and is read as written here.
 */
export const pidsAreHere = (lock: LockedHost): boolean =>
  (lock.host === undefined && lock.pidns === undefined) || lock.pidns === lockedHost().pidns;

/**
 * `work` with every other claim, judgement and clear of this dev lock waiting, whatever namespace it
 * runs in: a lock is published an instant before it is held, and a judge in between took it for one
 * nobody has. Never beside one that was stopped inside theirs (a paused container): it goes on from
 * there, and takes what was claimed meanwhile for stale. Where nothing can be locked, pids decide.
 */
export async function claimsOneAtATime<T>(stateDir: string, work: () => Promise<T>): Promise<T> {
  const binding = await flockBinding();
  let fd: number | undefined;
  let alone = true;
  try {
    if (binding.ok) {
      try {
        fd = openSync(join(stateDir, CLAIM_FILE), 'a');
        alone = binding.tryLock(fd);
        for (let tries = 1; !alone && tries < CLAIM_TRIES; tries += 1) {
          await Bun.sleep(CLAIM_RETRY_MS);
          alone = binding.tryLock(fd);
        }
      } catch {
        // No such directory yet, or a file system that cannot lock.
        alone = true;
      }
    }
    if (!alone) throw new DevClaimBusyError({ stateDir, path: join(stateDir, CLAIM_FILE) });
    return await work();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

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
 * Whether `lock` was written elsewhere and is still held there. Asked inside `claimsOneAtATime`, and
 * once its pid is no running process of this numbering, which another machine's may share.
 */
export async function heldElsewhere(stateDir: string, lock: LockedHost): Promise<boolean> {
  if (pidsAreHere(lock) && (lock.host === undefined || lock.host === lockedHost().host)) {
    return false;
  }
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

/** `x stop`, run where the holder is: through its container's id, or there by hand. */
export function stopThereFix(
  lock: LockedHost & { readonly dir?: { readonly path: string } },
): string {
  const state = lock.dir?.path;
  const root = state !== undefined && basename(state) === '.x' ? dirname(state) : undefined;
  if (lock.container === undefined) {
    return `x stop --json   # on ${lock.host ?? 'the host it runs on'}, ${root === undefined ? 'in this folder there' : `in ${quoteArg(root)}`}: no signal from here reaches it`;
  }
  const at = root === undefined ? '' : `-w ${quoteArg(root)} `;
  return `docker exec ${at}${lock.container} bunx x stop --json   # in the container it runs in`;
}
