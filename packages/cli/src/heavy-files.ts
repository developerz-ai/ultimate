// The ledger's files (`heavy-ledger.ts` has the protocol): how an entry is created locked, read for as
// long as its owner lives, revised in one step and swept once nobody holds it.

// why: flock needs real descriptors, and Bun ships no descriptor-level file API.
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
// why: Bun ships no path-join primitive.
import { dirname, join } from 'node:path';
import type { MadeAt } from './heavy-age';
import type { TryLock } from './heavy-flock';

export const LEDGER_POLL_MS = 100;
/** A temp file this old lost its creator: creating one takes microseconds. */
const STALE_TEMP_MS = 60_000;

export interface LedgerEntry extends MadeAt {
  readonly pid: number;
  readonly mb: number;
  readonly label: string;
  readonly cwd: string;
  /**
   * On a short run's alone, and what marks it as one: the command line that runs it in the main line
   * (`heavy-short.ts`). A version without a short line drops the field and counts the run as its own.
   */
  readonly again?: string;
}

export const isShort = (entry: LedgerEntry): boolean => entry.again !== undefined;

/** An admitted reservation, and the file whose lock it is. */
export interface LedgerHold extends LedgerEntry {
  readonly file: string;
}

export interface Held {
  readonly path: string;
  /** The locked descriptor. Handed to a child, it keeps the lock for as long as the child lives. */
  readonly fd: number;
  release(): void;
}

const codeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
}

function once(run: () => void): () => void {
  let spent = false;
  return () => {
    if (spent) return;
    spent = true;
    run();
  };
}

/** Where the waiters of each line stand. */
export const QUEUES = { main: 'queue', short: 'queue-short' } as const;
export type LedgerLine = keyof typeof QUEUES;

export function prepareLedger(dir: string): void {
  for (const sub of [...Object.values(QUEUES), 'holds', 'locks', 'revised']) {
    mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
  }
}

const parseEntry = (text: string): LedgerEntry | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return undefined;
    const field = (name: string): unknown => Reflect.get(value, name);
    const [pid, mb, at] = [field('pid'), field('mb'), field('at')];
    if (typeof pid !== 'number' || typeof mb !== 'number' || typeof at !== 'number') {
      return undefined;
    }
    const [again, up] = [field('again'), field('up')];
    return {
      pid,
      mb,
      at,
      label: String(field('label')),
      cwd: String(field('cwd')),
      ...(typeof up === 'number' ? { up } : {}),
      ...(typeof again === 'string' ? { again } : {}),
    };
  } catch {
    return undefined;
  }
};

/** A live hold whose document does not parse, charged `mb`: its owner and size are unknown. */
const unreadable = (mb: number): LedgerEntry => ({
  pid: 0,
  mb,
  label: 'an unreadable reservation',
  cwd: '',
  at: 0,
});

/** Where a hold's revised document lives, for the entry `name` under the ledger directory `sub`. */
const revisedPath = (sub: string, name: string): string => join(dirname(sub), 'revised', name);

/** A hold's revised document, or nothing when it was never shrunk. */
function readRevised(sub: string, name: string): string | undefined {
  try {
    return readFileSync(revisedPath(sub, name), 'utf8');
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return undefined;
    throw error;
  }
}

export interface Live {
  readonly name: string;
  readonly entry: LedgerEntry;
}

/**
 * The entries whose owner still holds their lock, in name order. A dead one is dropped. A live one
 * that does not parse is dropped too, unless `unreadableMb` is given: admission passes the whole
 * capacity, so a hold it cannot read is never one it admits past.
 *
 * Asked with a SHARED lock: an owner's is exclusive, and two that ask, or clear a dead one away, do not
 * see each other as its owner. No entry is ever locked again once it is here.
 */
export function liveEntries(
  dir: string,
  tryLock: TryLock,
  sweep: boolean,
  unreadableMb?: number,
): Live[] {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return [];
    throw error;
  }
  const live: Live[] = [];
  for (const name of names) {
    const path = join(dir, name);
    let fd: number;
    try {
      fd = openSync(path, 'r');
    } catch (error) {
      if (codeOf(error) === 'ENOENT') continue;
      throw error;
    }
    try {
      if (tryLock(fd, true)) {
        if (sweep) {
          // The revision first: a reader between the two still finds the larger original.
          unlinkQuiet(revisedPath(dir, name));
          unlinkQuiet(path);
        }
        continue;
      }
      const entry = parseEntry(readRevised(dir, name) ?? readFileSync(fd, 'utf8'));
      if (entry !== undefined) live.push({ name, entry });
      else if (unreadableMb !== undefined) live.push({ name, entry: unreadable(unreadableMb) });
    } finally {
      closeSync(fd);
    }
  }
  return live;
}

/** Whether the file at `path` is a reservation some live process still holds. */
export function isHeld(path: string, tryLock: TryLock): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return false;
  }
  try {
    return !tryLock(fd, true);
  } finally {
    closeSync(fd);
  }
}

/** The document at `path`, or nothing once its owner released it. */
export function readEntry(path: string): LedgerEntry | undefined {
  try {
    return parseEntry(readFileSync(path, 'utf8'));
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Gives up a temp file, and its lock with the descriptor: one that a failure left open would keep
 * everybody else waiting for as long as this process lives.
 */
function abandon(fd: number, temp: string): void {
  closeSync(fd);
  unlinkQuiet(temp);
}

/** Whole and locked under its temp name, THEN renamed in: no live entry is ever visible unlocked. */
function lockedTemp(
  temp: string,
  entry: LedgerEntry,
  lock: TryLock,
  write: WriteAll = writeFileSync,
): number | undefined {
  const fd = openSync(temp, 'wx');
  let whole = false;
  try {
    if (!lock(fd)) return undefined;
    write(fd, JSON.stringify(entry));
    whole = true;
    return fd;
  } finally {
    if (!whole) abandon(fd, temp);
  }
}

export function createEntry(
  root: string,
  sub: string,
  name: string,
  entry: LedgerEntry,
  lock: TryLock,
  write?: WriteAll,
): Held | undefined {
  const temp = join(root, `tmp-${name}`);
  const fd = lockedTemp(temp, entry, lock, write);
  if (fd === undefined) return undefined;
  try {
    renameSync(temp, join(root, sub, name));
  } catch (error) {
    abandon(fd, temp);
    throw error;
  }
  return heldEntry(root, sub, name, fd, lock);
}

/** The entry `name`, once it is there, by the descriptor that holds its lock. */
function heldEntry(root: string, sub: string, name: string, fd: number, lock: TryLock): Held {
  const path = join(root, sub, name);
  return {
    path,
    fd,
    // Close, then ask: a process that inherited the descriptor still has the lock, and what it uses
    // stays counted until it ends. The file is then a dead one's, for the next head to sweep.
    release: once(() => {
      closeSync(fd);
      if (isHeld(path, lock)) return;
      unlinkQuiet(join(root, 'revised', name));
      unlinkQuiet(path);
    }),
  };
}

/** Writes a whole document to a descriptor; a test passes one that stops part way. */
export type WriteAll = (fd: number, text: string) => void;

/**
 * Publish a shrunk hold's document as `revised/<name>`: written to a temp file, then renamed in, so a
 * reader sees the old document or the new one and never a torn one that parses smaller (200 cut to
 * 150 reads 100 with one digit down). The locked file keeps its inode, so the hold stays live. A
 * write that fails leaves the published document, and so the charge, as it was.
 */
export function publishRevised(
  root: string,
  name: string,
  text: string,
  write: WriteAll = writeFileSync,
): void {
  const temp = join(root, `tmp-${unique()}`);
  const fd = openSync(temp, 'wx');
  try {
    write(fd, text);
  } catch (error) {
    closeSync(fd);
    unlinkQuiet(temp);
    throw error;
  }
  closeSync(fd);
  renameSync(temp, join(root, 'revised', name));
}

/** Under the gate, where no shrink publishes: a temp that lost its creator, a revision its hold. */
export function sweepTemps(root: string, now: number): void {
  for (const name of readdirSync(join(root, 'revised'))) {
    try {
      statSync(join(root, 'holds', name));
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error;
      unlinkQuiet(join(root, 'revised', name));
    }
  }
  for (const name of readdirSync(root)) {
    if (!name.startsWith('tmp-')) continue;
    const path = join(root, name);
    try {
      if (now - statSync(path).mtimeMs > STALE_TEMP_MS) unlinkQuiet(path);
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error;
    }
  }
}

/** A short exclusive lock on `path`, or nothing when another descriptor has it. */
export function tryLockPath(
  path: string,
  label: string,
  tryLock: TryLock,
  write: WriteAll = writeFileSync,
): Held | undefined {
  const fd = openSync(path, 'a');
  let held = false;
  try {
    if (!tryLock(fd)) return undefined;
    ftruncateSync(fd, 0);
    write(fd, `pid ${String(process.pid)}: ${label}\n`);
    held = true;
    return { path, fd, release: once(() => closeSync(fd)) };
  } finally {
    // The lock with it, as in `abandon`.
    if (!held) closeSync(fd);
  }
}

/** Wait for `path`. `onWait` is told once, with whoever the file names as its holder. */
export async function lockPath(
  path: string,
  label: string,
  tryLock: TryLock,
  onWait?: (holder: string) => void,
  pollMs: number = LEDGER_POLL_MS,
): Promise<Held> {
  let told = false;
  for (;;) {
    const held = tryLockPath(path, label, tryLock);
    if (held !== undefined) return held;
    if (!told) {
      told = true;
      onWait?.(readFileSync(path, 'utf8').trim() || 'an unnamed holder');
    }
    await Bun.sleep(pollMs);
  }
}

export const unique = (): string => `${String(process.pid)}-${crypto.randomUUID()}`;

const STAMP_DIGITS = 15;

/**
 * A queue file's name, which IS its place in the line: the time it joined, and never before one that
 * is waiting already. The wall clock may be set back, and a name from it alone would then pass
 * everybody who joined before the change.
 */
function ticketName(queue: string): string {
  const newest = readdirSync(queue).reduce((latest, name) => {
    const stamp = Number(name.slice(0, STAMP_DIGITS));
    return Number.isSafeInteger(stamp) ? Math.max(latest, stamp) : latest;
  }, 0);
  return `${String(Math.max(Date.now(), newest + 1)).padStart(STAMP_DIGITS, '0')}-${unique()}`;
}

/** A joiner's file until it has a place. `tmp-`, so one whose joiner died is swept with the rest. */
const UNPLACED = 'tmp-join-';

/**
 * One try at a place in `line`. Only the rename gives one, and the name it gives is as old as the look
 * at who is there: so each joiner takes away every other file without a place before it looks. Whoever
 * was paused between its own look and its rename finds nothing to rename, and has been passed: of two
 * joiners, one sees the other in the line or has its file taken.
 */
function takePlace(
  root: string,
  line: LedgerLine,
  entry: LedgerEntry,
  lock: TryLock,
): (Held & { readonly name: string }) | 'passed' | undefined {
  const own = `${UNPLACED}${unique()}`;
  const temp = join(root, own);
  const fd = lockedTemp(temp, entry, lock);
  if (fd === undefined) return undefined;
  let placed = false;
  try {
    for (const other of readdirSync(root)) {
      if (other.startsWith(UNPLACED) && other !== own) unlinkQuiet(join(root, other));
    }
    const name = ticketName(join(root, QUEUES[line]));
    try {
      renameSync(temp, join(root, QUEUES[line], name));
    } catch (error) {
      if (codeOf(error) !== 'ENOENT') throw error;
      return 'passed';
    }
    placed = true;
    return { ...heldEntry(root, QUEUES[line], name, fd, lock), name };
  } finally {
    if (!placed) abandon(fd, temp);
  }
}

/** Between two looks at a lock that is held for one file's making. */
const JOIN_POLL_MS = 5;
/** What a join waits for that lock: past it, whoever has it was stopped and is not about to join. */
const JOIN_LIMIT_MS = 1_000;

/**
 * Stand in `line`. The lock lets one join at a time, so that nobody has its file taken but for a
 * reason. It guards neither memory nor the order (`takePlace` keeps that), so past the limit the place
 * is taken without it: nobody waits for a stopped process. Of the time to `by`, which `performance.now`
 * tells, half goes to that at most, so that a run still gets a place which is free. `over` once `by`
 * is past and each try was taken back.
 */
export async function joinQueue(
  root: string,
  line: LedgerLine,
  entry: LedgerEntry,
  tryLock: TryLock,
  by: number = Number.POSITIVE_INFINITY,
  random: () => number = Math.random,
): Promise<(Held & { readonly name: string }) | 'over' | undefined> {
  const path = join(root, 'joining');
  const began = performance.now();
  const until = began + Math.min(JOIN_LIMIT_MS, (by - began) / 2);
  let joining = tryLockPath(path, entry.label, tryLock);
  while (joining === undefined && performance.now() < until) {
    await Bun.sleep(JOIN_POLL_MS);
    joining = tryLockPath(path, entry.label, tryLock);
  }
  try {
    for (;;) {
      const ticket = takePlace(root, line, entry, tryLock);
      if (ticket !== 'passed') return ticket;
      // Apart from whoever else goes without the lock, or they take each other's file again.
      await Bun.sleep(random() * JOIN_POLL_MS);
      // After the pause, which may be what was left: the first try alone is made whatever the time.
      if (performance.now() >= by) return 'over';
    }
  } finally {
    joining?.release();
  }
}
