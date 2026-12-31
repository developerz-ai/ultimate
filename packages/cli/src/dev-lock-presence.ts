// Who has this folder, whatever namespace they run in. An `x dev` holds flock(2) on a file beside the
// dev lock from before it writes the lock to its end, and the kernel drops it with the process. So a
// lock nobody holds is one a hard kill left, and one somebody holds is live, where a pid says neither
// of a container over the same folder. The pid is for the signal alone.

// why: flock needs a real descriptor, and Bun ships no descriptor-level file API; it reads no link
// and answers '' for a file of /proc, which says it is empty.
import { closeSync, openSync, readFileSync, readlinkSync } from 'node:fs';
// why: Bun names the host nowhere.
import { hostname } from 'node:os';
// why: Bun ships no path API.
import { basename, dirname, join } from 'node:path';
import { renderThrowable, stringField } from '@ultimat3/core';
import { DevLockUnreadableError } from './dev-lock-errors';
import { flockBinding } from './heavy-flock';
import { quoteArg } from './shell-quote';

export const PRESENCE_FILE = 'dev.lock.held';
/** A probe has the file for one syscall: who finds it taken asks again before that is believed. */
const HOLD_TRIES = 20;
const HOLD_RETRY_MS = 5;
const SYSCTL_MS = 2_000;
/** What an `x dev` of 33.4 has locked for as long as its embedded database is open. */
const DATABASE_LOCK = 'pgdata.lock';

/** Where a lock was written: whose numbering its pids are in, and how to reach it from outside. */
export interface LockedHost {
  /** For the reader. A container may be given any name, and a laptop's changes with its network. */
  readonly host?: string;
  /** `machineId()`. Absent from a lock of 33.4 and before. */
  readonly machine?: string;
  /** The container's id, where it is one: `docker exec` takes no host name. */
  readonly container?: string;
}

const matched = (value: unknown, shape: RegExp): string | undefined =>
  typeof value === 'string' ? shape.exec(value)?.[1] : undefined;

/** As they are spelled, and safe to print: a lock is a file anybody may edit. */
export const readLockedHost = (value: Partial<Record<keyof LockedHost, unknown>>): LockedHost => {
  const host = matched(value.host, /^([\w.-]{1,255})$/);
  const machine = matched(value.machine, /^([\w./-]{1,255})$/);
  const container = matched(value.container, /^([0-9a-f]{12,64})$/);
  return {
    ...(host === undefined ? {} : { host }),
    ...(machine === undefined ? {} : { machine }),
    ...(container === undefined ? {} : { container }),
  };
};

const orUndefined = (read: () => string): string | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

/**
 * Which numbering a pid is in, as one word: this boot of this machine, and the PID namespace. Every
 * kernel gives its first namespace one number, so the boot is what tells two machines apart. macOS
 * has no namespaces and names its boot. Windows says neither, and its name does not change: hashed,
 * for it may be spelled in letters `readLockedHost` does not take.
 */
export const machineIn = (proc: string, host: string): string =>
  orUndefined(() => {
    const boot = readFileSync(`${proc}/sys/kernel/random/boot_id`, 'utf8').trim();
    return `${boot}/${readlinkSync(`${proc}/self/ns/pid`).replace(/\D/g, '')}`;
  }) ??
  matched(
    orUndefined(() =>
      Bun.spawnSync(['/usr/sbin/sysctl', '-n', 'kern.bootsessionuuid'], { timeout: SYSCTL_MS })
        .stdout.toString()
        .trim(),
    ),
    /^([0-9A-F-]{36})$/i,
  ) ??
  new Bun.CryptoHasher('sha256').update(host).digest('hex');

let known: string | undefined;
export const machineId = (): string => {
  known ??= machineIn('/proc', hostname());
  return known;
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
    machine: machineId(),
    container: containerOf(orUndefined(() => readFileSync('/proc/self/mountinfo', 'utf8')) ?? ''),
  });

/**
 * Whether a pid in `lock` is one of this process's numbering: asked before any of them is looked up,
 * compared with this process's own or signalled. A lock of 33.4 and before does not say; what it does
 * say of its process, the start time, is compared wherever its pid is.
 */
export const pidsAreHere = (lock: LockedHost): boolean =>
  lock.machine === undefined || lock.machine === machineId();

/**
 * Another user's file, that of root in a container say, may only be read here, and flock takes that
 * as well. Never first: over NFS an exclusive lock wants to write.
 */
function openToLock(path: string, flags: 'a' | 'r+'): number {
  try {
    return openSync(path, flags);
  } catch {
    return openSync(path, 'r');
  }
}

/** What this process holds, by state directory. */
const held = new Map<string, number>();

/**
 * Take the folder: `taken`, or `busy` where another process has it. `undefined` where neither can be
 * said (Windows, a file system that cannot lock) or this process has it: then the pids decide.
 */
export async function holdPresence(
  stateDir: string,
  tries = HOLD_TRIES,
): Promise<'taken' | 'busy' | undefined> {
  const binding = await flockBinding();
  if (held.has(stateDir) || !binding.ok) return undefined;
  let fd: number | undefined;
  try {
    fd = openToLock(join(stateDir, PRESENCE_FILE), 'a');
    for (let left = tries; ; ) {
      if (binding.tryLock(fd)) {
        held.set(stateDir, fd);
        return 'taken';
      }
      left -= 1;
      if (left === 0) break;
      await Bun.sleep(HOLD_RETRY_MS);
    }
  } catch {
    if (fd !== undefined) closeSync(fd);
    return undefined;
  }
  closeSync(fd);
  return 'busy';
}

export function dropPresence(stateDir: string): void {
  const fd = held.get(stateDir);
  if (fd === undefined) return;
  held.delete(stateDir);
  closeSync(fd);
}

/**
 * Whether anybody has the folder. `false` on Windows, which has no such lock. A file that is there
 * and cannot be asked is refused: read as held by nobody, it gave a running container's folder away.
 */
export async function presenceHeld(stateDir: string, file = PRESENCE_FILE): Promise<boolean> {
  const binding = await flockBinding();
  if (!binding.ok) return false;
  let fd: number | undefined;
  try {
    fd = openToLock(join(stateDir, file), 'r+');
    return !binding.tryLock(fd);
  } catch (error) {
    if (stringField(error, 'code') === 'ENOENT') return false;
    const path = join(stateDir, 'dev.lock');
    throw new DevLockUnreadableError({ path, stateDir, unasked: renderThrowable(error) });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Whether the `x dev` behind a lock whose process does not run here has the folder all the same. One
 * of another machine is held or it is stale (`busy`, where the caller found it so). One of 33.4 names no
 * machine, so a pid nobody has here proves nothing: its open database says it lives. With a database
 * server there is no such sign, nor anything in the folder two of them could spoil.
 */
export const heldElsewhere = async (
  stateDir: string,
  lock: LockedHost,
  busy = false,
): Promise<boolean> =>
  pidsAreHere(lock)
    ? lock.machine === undefined && (await presenceHeld(stateDir, DATABASE_LOCK))
    : busy || (!held.has(stateDir) && (await presenceHeld(stateDir)));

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
