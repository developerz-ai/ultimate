// The dev lock as a file: what `.x/dev.lock` says, and how it is read, replaced, handed over and
// removed. Who may claim it is `dev-lock.ts`'s.

// why: Bun has no rename or unlink, and `clearLock` runs from `() => void` shutdown callbacks, so
// all of it is sync. Bun ships no path API either.
import { readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringField } from '@ultimat3/core';
import { readCommandName } from './dev-command-name';
import { fileId } from './dev-file-id';
import { reusedPid, startedOf } from './dev-lock-identity';
import { dropPresence, type LockedHost, pidsAreHere, readLockedHost } from './dev-lock-presence';

/** Where the running dev server records itself, inside the state directory it already owns. */
export const DEV_LOCK_FILE = 'dev.lock';

export interface DevLock extends LockedHost {
  readonly pid: number;
  readonly port: number;
  readonly url: string;
  /**
   * ISO 8601: the claim, the boot or the hand-over it was last written for. A fresh one tells a
   * command that asks this holder to wait for its boot (`askDev`). A stale lock is decided by the
   * pid, never by the clock.
   */
  readonly startedAt: string;
  /** The holder's OS start time (`dev-lock-identity.ts`): a reused pid does not match it. */
  readonly started?: string;
  /**
   * The process that starts the holder again when a save asks for it (`dev-supervisor.ts`). It has
   * the lock itself from one child to the next, so a restarting `x dev` is never absent.
   */
  readonly supervisor?: LockedProcess;
  /** The supervisor has the lock and starts nothing until the next save: nobody has the database. */
  readonly waiting?: true;
  /** The state directory it was written in: `cp -r` takes the lock of a running `x dev` along. */
  readonly dir?: LockedDir;
  /** The command that holds it (`x mcp serve` boots a server too, to take pictures of). */
  readonly command?: string;
}

/** A directory as the lock names it: its path then, and which one it is, whatever its path is now. */
export interface LockedDir {
  readonly path: string;
  readonly id: string;
}

/** One process as the lock names it. */
export interface LockedProcess {
  readonly pid: number;
  readonly started?: string;
}

export const lockPath = (stateDir: string): string => join(stateDir, DEV_LOCK_FILE);

/**
 * Parse a lock file's contents. Total: a truncated or hand-edited file is a stale lock, not a
 * crash — this runs on the path whose entire job is to make a confusing failure clear.
 */
export const parseLock = (raw: string): DevLock | null => {
  try {
    const value = JSON.parse(raw) as Partial<DevLock>;
    if (typeof value.pid !== 'number' || typeof value.port !== 'number') return null;
    const { supervisor, dir } = value;
    const command = readCommandName(value.command);
    return {
      pid: value.pid,
      port: value.port,
      url: typeof value.url === 'string' ? value.url : `http://localhost:${value.port}`,
      startedAt: typeof value.startedAt === 'string' ? value.startedAt : '',
      ...startTime(value),
      ...(typeof supervisor?.pid === 'number'
        ? { supervisor: { pid: supervisor.pid, ...startTime(supervisor) } }
        : {}),
      ...(value.waiting === true ? { waiting: true } : {}),
      ...readLockedHost(value),
      ...(typeof dir?.path === 'string' && typeof dir.id === 'string'
        ? { dir: { path: dir.path, id: dir.id } }
        : {}),
      ...(command === undefined ? {} : { command }),
    };
  } catch {
    return null;
  }
};

const startTime = ({ started }: Partial<LockedProcess>): { readonly started?: string } =>
  typeof started === 'string' ? { started } : {};

/**
 * Is the pid in the lock still running? Signal 0 checks for existence without delivering anything.
 *
 * A hard kill leaves the lock behind, which is the common case and must NOT block the next boot —
 * so a dead pid means the lock is stale and gets cleared. The rare wrong answer is a recycled pid
 * belonging to something else; the cost of that is one unnecessary refusal that `--port` resolves,
 * against the cost of the alternative, which is a silent second writer on a single-writer database.
 */
export const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists and belongs to another user. Alive, and not ours to signal.
    // `stringField`, never a cast plus a property read: the rule `metrics-endpoint.ts` states and
    // `caught-value-reads.test.ts` enforces — a getter that throws would take this path down one
    // line before the guard meant to make it safe, and this guard decides whether a second `x dev`
    // is allowed to open a single-writer data directory.
    return stringField(error, 'code') === 'EPERM';
  }
};

const realDir = (stateDir: string): string => {
  try {
    return realpathSync(stateDir);
  } catch {
    return stateDir;
  }
};

/** `dir` for a lock written in `stateDir`; nothing where the directory cannot be told apart. */
export const lockedDir = (stateDir: string): { readonly dir?: LockedDir } => {
  const id = fileId(stateDir);
  return id === undefined ? {} : { dir: { path: realDir(stateDir), id } };
};

/**
 * Whether `lock` came to `stateDir` inside a copy of the project, so it names the ORIGINAL's
 * `x dev`. Either half says it is this one's own: a project that moved, and a bind mount, keep the
 * directory under another path; one restored from a backup keeps the path. A lock from before 33.3
 * says neither, and is read as this directory's.
 */
export const isCopiedLock = ({ dir }: DevLock, stateDir: string): boolean =>
  dir !== undefined && dir.id !== fileId(stateDir) && dir.path !== realDir(stateDir);

/** The lock as it stands, whoever it names; `undefined` when missing, unreadable or a copy's. */
export const writtenLock = (stateDir: string): DevLock | undefined => {
  try {
    const lock = parseLock(readFileSync(lockPath(stateDir), 'utf-8'));
    return lock === null || isCopiedLock(lock, stateDir) ? undefined : lock;
  } catch {
    return undefined;
  }
};

/**
 * Whether the lock still names this process. `.x` may be deleted under a running `x dev`, and the
 * next one's lock lies there then: it is not this process's to stamp, hand over or remove.
 */
export const holdsLock = (stateDir: string): boolean => {
  const lock = writtenLock(stateDir);
  // Two containers of one image number their processes alike.
  return lock?.pid === process.pid && pidsAreHere(lock);
};

/**
 * The lock a LIVE `x dev` holds on this state directory, or `undefined` — for a command that must
 * not run beside one (`x db reset` deletes the data directory that process has open). A missing,
 * unreadable or stale lock is no holder: only `preflight` may clear one.
 */
export const liveDevLock = (stateDir: string): DevLock | undefined => {
  const lock = writtenLock(stateDir);
  return lock !== undefined && pidsAreHere(lock) && isProcessAlive(lock.pid) ? lock : undefined;
};

/**
 * Whether a process `lock` names runs here: itself, or the supervisor it names. Its pid is one of
 * this numbering, alive, and not handed to another process since.
 */
export const runsHere = async (
  lock: DevLock,
  named: LockedProcess = lock,
  alive: (pid: number) => boolean = isProcessAlive,
): Promise<boolean> => pidsAreHere(lock) && alive(named.pid) && !(await reusedPid(named));

/** A sibling of the lock, unique to this process and call, where its bytes are staged. */
export const stagingPath = (path: string): string =>
  `${path}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;

export const lockText = (lock: DevLock): string => `${JSON.stringify(lock, null, 2)}\n`;

/**
 * Staged and renamed over what is there, never rewritten in place: a truncate-then-write leaves an
 * empty lock for an instant, and a preflight reading it then would clear a live claim as stale.
 */
export const putLock = (stateDir: string, lock: DevLock): void => {
  const path = lockPath(stateDir);
  const staged = stagingPath(path);
  writeFileSync(staged, lockText(lock));
  renameSync(staged, path);
};

/**
 * Record this process. The claim is already on disk — `preflight` took it — so this REFINES it
 * with the address the server actually bound, which is the one field the preflight could not know.
 */
export const writeLock = async (stateDir: string, lock: DevLock): Promise<void> => {
  putLock(
    stateDir,
    lock.started === undefined ? { ...lock, ...(await startedOf(lock.pid)) } : lock,
  );
};

/**
 * `lock` to the supervisor it names, for the time between its child and the next: stamped now, so a
 * command that asks the holder waits for the boot (`askDev`). Without one, there is nobody to hold it.
 */
export const handOver = (stateDir: string, held: DevLock): void => {
  if (!holdsLock(stateDir)) return;
  // `started` is this process's: beside the supervisor's pid it says that pid was reused.
  const { supervisor, started: _started, ...lock } = held;
  if (supervisor === undefined) clearLock(stateDir);
  else putLock(stateDir, { ...lock, ...supervisor, startedAt: new Date().toISOString() });
};

/**
 * Remove this process's. Safe to call twice — shutdown paths overlap, and a throw here would mask
 * the real one.
 */
export const clearLock = (stateDir: string): void => {
  try {
    if (holdsLock(stateDir)) unlinkSync(lockPath(stateDir));
  } catch {
    // Never written, already removed, or removed by a concurrent shutdown. Nothing to report.
  } finally {
    // After the lock: one still there and held by nobody is another container's to clear and claim,
    // and the unlink above would then remove the claim it made.
    dropPresence(stateDir);
  }
};
