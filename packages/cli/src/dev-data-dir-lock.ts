// Who has an embedded data directory open. PGlite takes one opener and no lock of its own: a second
// one read stale rows, and a kill after it lost every row (2026-12-24). So the opener holds flock(2)
// on `<dataDir>.lock` for as long as the directory is open.
//
// The kernel drops it with the process, however that ends, so nothing here is ever stale, and neither
// file is ever deleted by the framework. A developer may delete them, and an older CLI takes no lock,
// so a hold can say it is not alone.

// why: flock needs a real descriptor, and Bun ships no descriptor-level file API and no mkdir.
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeSync,
} from 'node:fs';
// why: Bun names the host nowhere.
import { hostname } from 'node:os';
// why: Bun ships no path API.
import { dirname, join } from 'node:path';
import { logger, renderThrowable, stringField, systemClock } from '@ultimat3/core';
import { DbError } from '@ultimat3/db';
import { commandName, readCommandName } from './dev-command-name';
import { fileId } from './dev-file-id';
import { DevStateUnwritableError } from './dev-lock-errors';
import { flockBinding, type TryLock } from './heavy-flock';
import { quoteArg } from './shell-quote';

/** How long an opener waits for the one before it: past any short command, well inside a tool call. */
const OPEN_WAIT_MS = 30_000;
/** When the wait is said: a command that is only closing is gone long before. */
const SAID_AFTER_MS = 1_000;
const POLL_MS = 50;

const lockFile = (dataDir: string): string => `${dataDir}.lock`;
/** Held by the opener that is next, so a holder can see that one waits, and openers take turns. */
const nextFile = (dataDir: string): string => `${dataDir}.next`;

export interface DataDirHold {
  /** The database is open from here on: what the two below compare with. */
  opened(): void;
  /**
   * Whether the lock and the database at the path are still the ones held. A deleted lock keeps
   * nobody out, and what lies there now may be another process's database.
   */
  isCurrent(): boolean;
  /**
   * `isCurrent`, and nobody else opened the directory or wrote over it since: a CLI from before the
   * lock takes none, and neither does a `cp` of a backup.
   */
  isUntouched(): boolean;
  /** The control file as `stamp` has it was written by the holder (`dev-data-dir-checkpoint.ts`). */
  wrote(stamp: string): void;
  release(): void;
}

/** What this process holds, by directory. */
const holds = new Map<string, DataDirHold>();

const controlFile = (dataDir: string): string => join(dataDir, 'global/pg_control');

/** By `ctime`: `cp -a` puts the `mtime` back. */
function fileStamp(path: string): string | undefined {
  try {
    const { ino, ctimeNs } = statSync(path, { bigint: true });
    return `${String(ino)}:${String(ctimeNs)}`;
  } catch {
    return undefined;
  }
}

/** Postgres pads pg_control to 8 KiB. Read one extra byte to refuse an oversized replacement. */
const CONTROL_BYTES = 8192;

/**
 * PGlite's control file as it stands. PGlite writes it when it opens a directory and when it closes
 * one, and between the two only for a statement that checkpoints. It has no checkpoints of its own
 * accord (0.6.3: none past `checkpoint_timeout`, and none past `max_wal_size`).
 * Include the bytes: in-place writes within one filesystem clock tick can share a `ctime`.
 */
export function controlStamp(dataDir: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(controlFile(dataDir), constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(CONTROL_BYTES)) return undefined;
    const bytes = Buffer.alloc(CONTROL_BYTES + 1);
    const read = readSync(fd, bytes);
    if (BigInt(read) !== stat.size) return undefined;
    return `${String(stat.dev)}:${String(stat.ino)}:${String(stat.ctimeNs)}:${bytes.toString('base64', 0, read)}`;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * What no statement writes: Postgres makes the first anew at every open and removes it at a clean
 * close (PGlite 0.5.10 to 0.6.4), and the second is as old as the database. So another opener shows
 * in the one and a backup copied over it in the other, whatever this process writes itself.
 */
const openerStamp = (dataDir: string): string =>
  ['postmaster.pid', 'PG_VERSION'].map((name) => fileStamp(join(dataDir, name))).join();

/** `lock` is `undefined` where the lock cannot be taken: opened as before, on `dev.lock`'s word. */
function holdOf(dataDir: string, lock: number | undefined): DataDirHold {
  const kept = new Map<string, number>();
  if (lock !== undefined) kept.set(lockFile(dataDir), lock);
  let opener: string | undefined;
  let control: string | undefined;
  /** Deleted before `opened` could take a descriptor to compare with. */
  let gone = false;
  let held = true;
  // Compared by descriptor: a deleted file held open keeps its number from the one that follows it.
  const isCurrent = (): boolean =>
    !gone && [...kept].every(([path, fd]) => fileId(path) === fileId(fd));
  const hold: DataDirHold = {
    opened: () => {
      if (!held) return;
      const path = controlFile(dataDir);
      opener = openerStamp(dataDir);
      control = controlStamp(dataDir);
      try {
        if (lock !== undefined && !kept.has(path)) kept.set(path, openSync(path, 'r'));
      } catch {
        // Told by the look below: what could not be opened is there, or it is not.
      }
      gone = control === undefined || fileId(path) === undefined;
    },
    isCurrent,
    isUntouched: () =>
      isCurrent() &&
      (opener === undefined ||
        (opener === openerStamp(dataDir) && control === controlStamp(dataDir))),
    wrote: (stamp) => {
      control = stamp;
    },
    release: () => {
      // Once: the number is another file's as soon as it is closed.
      if (!held) return;
      held = false;
      for (const fd of kept.values()) closeSync(fd);
      kept.clear();
      if (holds.get(dataDir) === hold) holds.delete(dataDir);
    },
  };
  holds.set(dataDir, hold);
  return hold;
}

/** The hold this process has on `dataDir`, if it has one. */
export const heldDataDir = (dataDir: string): DataDirHold | undefined => holds.get(dataDir);

/** A directory this process has open that was deleted from under it, or whose lock was. */
export function lostDataDir(): string | undefined {
  for (const [dataDir, hold] of holds) if (!hold.isCurrent()) return dataDir;
  return undefined;
}

interface LockFiles {
  readonly tryLock: TryLock;
  readonly lock: number;
  readonly next: number;
}

async function openLocks(dataDir: string): Promise<LockFiles | undefined> {
  const binding = await flockBinding();
  if (!binding.ok) return undefined;
  const opened: number[] = [];
  const open = (path: string): number => {
    const fd = openSync(path, 'a');
    opened.push(fd);
    return fd;
  };
  try {
    mkdirSync(dirname(dataDir), { recursive: true });
    const files = {
      tryLock: binding.tryLock,
      lock: open(lockFile(dataDir)),
      next: open(nextFile(dataDir)),
    };
    // Asked once here: a file system that cannot lock throws on the first try or on none.
    binding.tryLock(files.next);
    return files;
  } catch (error) {
    for (const fd of opened) closeSync(fd);
    // Another user's lock, that of root in a container say, who may have the database open.
    if (stringField(error, 'code') === 'EACCES') {
      const path = stringField(error, 'path') ?? lockFile(dataDir);
      throw new DevStateUnwritableError({ stateDir: path, error });
    }
    logger.warn('the embedded database is opened without a lock', {
      dataDir,
      cause: renderThrowable(error),
    });
    return undefined;
  }
}

interface Holder {
  readonly pid: number;
  /** Set where it is not this one: a folder shared with a container, whose pids mean nothing here. */
  readonly host: string | undefined;
  readonly command: string | undefined;
}

/** `<pid> <host> <command>`, as a holder writes itself down. */
const signature = (): string => `${String(process.pid)} ${hostname()} ${commandName() ?? ''}`;

/** The holder, as it wrote itself; `undefined` in the instant before it did. */
function holderOf(dataDir: string): Holder | undefined {
  let text: string;
  try {
    text = readFileSync(lockFile(dataDir), 'utf8');
  } catch {
    return undefined;
  }
  const [, pid, host, command] = /^(\d+) ([\w.-]+) (.*)$/.exec(text) ?? [];
  if (pid === undefined) return undefined;
  return {
    pid: Number(pid),
    host: host === hostname() ? undefined : host,
    command: readCommandName(command),
  };
}

const named = (holder: Holder | undefined): string => {
  if (holder === undefined) return 'another process';
  const { pid, host, command } = holder;
  const who = `pid ${String(pid)}${command === undefined ? '' : ` (${command})`}`;
  return host === undefined
    ? who
    : `${who} on ${host} (a container or a machine this folder is shared with)`;
};

function openElsewhere(dataDir: string, waitedMs: number): DbError {
  const holder = holderOf(dataDir);
  return new DbError({
    code: 'X_DB_LOCK_TIMEOUT',
    cause: `${named(holder)} has the embedded database at ${dataDir} open, and still had it after ${String(Math.round(waitedMs / 1000))} s: embedded Postgres takes one process at a time`,
    fix:
      holder === undefined || holder.host !== undefined
        ? `cat ${quoteArg(lockFile(dataDir))}   # the pid and the host of what holds it: end it there, then run this again`
        : `ps -o pid,etime,args -p ${String(holder.pid)}   # what holds it: wait for it or stop it, then run this again`,
  });
}

/**
 * Take `dataDir` for this process, waiting for whoever has it: a command that ends, an MCP server
 * that gives it up on seeing this wait (`dataDirWanted`). First come, first served. `X_DB_LOCK_TIMEOUT`
 * past `waitMs`. One hold per opener, so two clients of one process wait for each other too.
 */
export async function holdDataDir(
  dataDir: string,
  /** Asked on every turn of the wait: a throw ends it. */
  meanwhile: () => Promise<void> = async () => undefined,
  waitMs: number = OPEN_WAIT_MS,
): Promise<DataDirHold> {
  const started = systemClock.monotonic();
  for (;;) {
    const hold = await takeDataDir(dataDir, meanwhile, waitMs, started);
    if (hold.isCurrent()) return hold;
    // Deleted while this waited for it: another opener may have the one that is there now.
    hold.release();
    const waited = systemClock.monotonic() - started;
    if (waited >= waitMs) throw openElsewhere(dataDir, waited);
  }
}

/** The lock at the path as it was when this began to wait. */
async function takeDataDir(
  dataDir: string,
  meanwhile: () => Promise<void>,
  waitMs: number,
  started: number,
): Promise<DataDirHold> {
  const files = await openLocks(dataDir);
  if (files === undefined) return holdOf(dataDir, undefined);
  const { tryLock, lock, next } = files;
  let said = false;
  const take = async (fd: number): Promise<void> => {
    while (!tryLock(fd)) {
      const waited = systemClock.monotonic() - started;
      if (waited >= waitMs) throw openElsewhere(dataDir, waited);
      if (!said && waited >= SAID_AFTER_MS) {
        said = true;
        logger.warn('waiting for the embedded database', {
          dataDir,
          holder: named(holderOf(dataDir)),
        });
      }
      await meanwhile();
      await Bun.sleep(POLL_MS);
    }
  };
  try {
    await take(next);
    await take(lock);
    ftruncateSync(lock);
    writeSync(lock, signature());
  } catch (error) {
    closeSync(lock);
    throw error;
  } finally {
    closeSync(next);
  }
  return holdOf(dataDir, lock);
}

/**
 * Whether a directory this process holds is to be given up: an opener waits for it, or it is no
 * longer this process's alone. `true` where that cannot be asked.
 */
export async function dataDirWanted(dataDir: string): Promise<boolean> {
  if (heldDataDir(dataDir)?.isUntouched() === false) return true;
  const binding = await flockBinding();
  if (!binding.ok) return true;
  let next: number | undefined;
  try {
    next = openSync(nextFile(dataDir), 'a');
    return !binding.tryLock(next);
  } catch {
    // A file system that refuses the lock refused the holder's too: nothing would ever tell it.
    return true;
  } finally {
    if (next !== undefined) closeSync(next);
  }
}
