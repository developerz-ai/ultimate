// The machine's memory ledger: reservations weighted in MB, admitted first come, first served, every
// one a file its owner holds an flock on. A file nobody holds is dead by definition, so a holder or
// waiter killed by any signal stops counting at that instant and no take-over exists to race.
//
//   queue/<time>-<pid>-<id>   a waiter        holds/<pid>-<id>   an admitted reservation
//   gate                      the admission critical section; only the queue's head takes it
//   revised/<pid>-<id>        a shrunk hold's document, renamed in whole; the lock file never moves
//
// A holder hands its locked descriptor to the workload, so the kernel frees a reservation only when
// the holder AND the workload are gone: killing a wrapper never frees memory its child still uses.
// Holders never wait while holding and children inherit the hold, so the ledger cannot deadlock.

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
  writeSync,
} from 'node:fs';
// why: Bun ships no path-join primitive.
import { dirname, join } from 'node:path';
import { HeavyLedgerUnavailableError, HeavyWaitExpiredError } from './heavy-errors';
import type { TryLock } from './heavy-flock';
import type { CpuReading } from './heavy-pressure';
import { cpuAdmission } from './heavy-pressure';

export const LEDGER_POLL_MS = 100;
/** A temp file this old lost its creator: creating one takes microseconds. */
const STALE_TEMP_MS = 60_000;

export interface LedgerEntry {
  readonly pid: number;
  readonly mb: number;
  readonly label: string;
  readonly cwd: string;
  readonly at: number;
}

/** An admitted reservation, and the file whose lock it is. */
export interface LedgerHold extends LedgerEntry {
  readonly file: string;
}

export interface LedgerView {
  readonly holds: readonly LedgerHold[];
  /** Oldest first: index 0 is the next admission. */
  readonly queue: readonly LedgerEntry[];
}

export interface Held {
  readonly path: string;
  /** The locked descriptor. Handed to a child, it keeps the lock for as long as the child lives. */
  readonly fd: number;
  release(): void;
}

export interface Reservation extends Held {
  readonly units: number;
  readonly mb: number;
  readonly waitedMs: number;
  /**
   * Hold `units` (fewer than granted) from now on: a lease narrowed after admission gives the rest
   * back, so a queued run is admitted against what this one really runs. Never widens.
   */
  shrink(units: number): Promise<void>;
}

export interface ReserveInput {
  readonly dir: string;
  readonly capacityMb: number;
  /** MB one unit costs: a measured peak (`heavy-weights.ts`). */
  readonly unitMb: number;
  readonly units: number;
  /** MB the run costs however wide it is: the parent and whatever its workers share. */
  readonly baseMb?: number;
  /** Fewest units worth starting with. A run of workers narrows to what fits, down to this. */
  readonly minUnits?: number;
  readonly label: string;
  readonly cwd: string;
  readonly tryLock: TryLock;
  readonly pollMs?: number;
  /** Give up after this long in the queue. `0` is one attempt; unset waits for as long as it takes. */
  readonly maxWaitMs?: number;
  /** The CPU reading the head is judged by (`heavy-pressure.ts`); absent, CPU never holds it. */
  readonly cpu?: () => CpuReading;
  readonly onWait?: (wait: LedgerWait) => void;
}

export interface LedgerWait {
  readonly needMb: number;
  readonly usedMb: number;
  readonly capacityMb: number;
  readonly position: number;
  readonly queued: number;
  readonly holds: readonly LedgerEntry[];
  /** Set when memory fits and the CPU is what holds the head back. */
  readonly cpu?: CpuReading;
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

export function prepareLedger(dir: string): void {
  for (const sub of ['queue', 'holds', 'locks', 'revised']) {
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
    return { pid, mb, at, label: String(field('label')), cwd: String(field('cwd')) };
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

interface Live {
  readonly name: string;
  readonly entry: LedgerEntry;
}

/**
 * The entries whose owner still holds their lock, in name order. A dead one is dropped. A live one
 * that does not parse is dropped too, unless `unreadableMb` is given: admission passes the whole
 * capacity, so a hold it cannot read is never one it admits past.
 */
function liveEntries(dir: string, tryLock: TryLock, sweep: boolean, unreadableMb?: number): Live[] {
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
      if (tryLock(fd)) {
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

export const readLedger = (dir: string, tryLock: TryLock): LedgerView => ({
  holds: liveEntries(join(dir, 'holds'), tryLock, false).map((one) => ({
    ...one.entry,
    file: join(dir, 'holds', one.name),
  })),
  queue: liveEntries(join(dir, 'queue'), tryLock, false).map((one) => one.entry),
});

/** Whether the file at `path` is a reservation some live process still holds. */
export function isHeld(path: string, tryLock: TryLock): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return false;
  }
  try {
    return !tryLock(fd);
  } finally {
    closeSync(fd);
  }
}

/** Created under a temp name, locked, THEN renamed in: no live entry is ever visible unlocked. */
function createEntry(root: string, sub: string, name: string, entry: LedgerEntry, lock: TryLock) {
  const temp = join(root, `tmp-${name}`);
  const fd = openSync(temp, 'wx');
  if (!lock(fd)) {
    closeSync(fd);
    unlinkQuiet(temp);
    return undefined;
  }
  writeSync(fd, JSON.stringify(entry));
  const path = join(root, sub, name);
  renameSync(temp, path);
  // Unlink before close: the lock must outlast the file, or a sweeper could judge it dead.
  return {
    path,
    fd,
    release: once(() => {
      unlinkQuiet(join(root, 'revised', name));
      unlinkQuiet(path);
      closeSync(fd);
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
function sweepTemps(root: string, now: number): void {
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
export function tryLockPath(path: string, label: string, tryLock: TryLock): Held | undefined {
  const fd = openSync(path, 'a');
  let held = false;
  try {
    held = tryLock(fd);
  } finally {
    if (!held) closeSync(fd);
  }
  if (!held) return undefined;
  ftruncateSync(fd, 0);
  writeSync(fd, `pid ${String(process.pid)}: ${label}\n`);
  return { path, fd, release: once(() => closeSync(fd)) };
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

const unique = (): string => `${String(process.pid)}-${crypto.randomUUID()}`;

/** How many units fit now, or 0 when even `min` does not. Too big for the ledger runs alone. */
export function unitsThatFit(input: {
  readonly capacityMb: number;
  readonly usedMb: number;
  readonly unitMb: number;
  readonly units: number;
  readonly minUnits: number;
  readonly baseMb?: number;
}): number {
  const { usedMb, unitMb, units } = input;
  const capacityMb = input.capacityMb - (input.baseMb ?? 0);
  const most = Math.max(1, Math.floor(capacityMb / unitMb));
  const want = Math.min(units, most);
  const min = Math.min(input.minUnits, want);
  if (usedMb === 0) return want;
  const fit = Math.min(want, Math.floor((capacityMb - usedMb) / unitMb));
  return fit >= min ? fit : 0;
}

/**
 * Join the queue and return once admitted. First come, first served: only the head may admit, so a
 * big request is never starved by small ones slipping past it. The gate is held for one check at a
 * time and never across a wait, so a head that dies leaves nothing behind.
 */
export async function reserve(input: ReserveInput): Promise<Reservation> {
  const { dir, tryLock, capacityMb, unitMb, units } = input;
  const baseMb = input.baseMb ?? 0;
  // A NaN passes `??` and would turn the wait into a spin on the ledger directory.
  const pollMs = Number.isFinite(input.pollMs) ? (input.pollMs as number) : LEDGER_POLL_MS;
  prepareLedger(dir);
  const started = performance.now();
  const base = { pid: process.pid, label: input.label, cwd: input.cwd };
  const name = `${String(Date.now()).padStart(15, '0')}-${unique()}`;
  const ticket = createEntry(
    dir,
    'queue',
    name,
    { ...base, mb: baseMb + units * unitMb, at: Date.now() },
    tryLock,
  );
  if (ticket === undefined) throw new HeavyLedgerUnavailableError('a new queue file was locked');
  const minUnits = input.minUnits ?? 1;
  let said = '';
  /** When the head started waiting on CPU alone: `CPU_WAIT_LIMIT_MS` is counted from here. */
  let cpuBlockedAt: number | undefined;
  try {
    for (;;) {
      let cpu: CpuReading | undefined;
      const queue = liveEntries(join(dir, 'queue'), tryLock, true);
      const position = queue.findIndex((one) => one.name === name);
      if (position === -1) throw new HeavyLedgerUnavailableError(`${dir} was removed mid-wait`);
      let holds = liveEntries(join(dir, 'holds'), tryLock, position === 0, capacityMb);
      if (position === 0) {
        const gate = tryLockPath(join(dir, 'gate'), input.label, tryLock);
        if (gate !== undefined) {
          try {
            sweepTemps(dir, Date.now());
            // Re-read under the gate: an admission may have landed since the read above.
            holds = liveEntries(join(dir, 'holds'), tryLock, true, capacityMb);
            const usedMb = holds.reduce((sum, one) => sum + one.entry.mb, 0);
            const granted = unitsThatFit({ capacityMb, usedMb, unitMb, units, minUnits, baseMb });
            const reading = granted > 0 ? input.cpu?.() : undefined;
            const now = performance.now();
            const verdict = cpuAdmission({
              reading,
              running: holds.length,
              blockedMs: cpuBlockedAt === undefined ? 0 : now - cpuBlockedAt,
            });
            if (granted > 0 && verdict === 'wait') {
              cpuBlockedAt ??= now;
              cpu = reading;
            } else cpuBlockedAt = undefined;
            if (granted > 0 && verdict === 'admit') {
              const mb = baseMb + granted * unitMb;
              const entry = { ...base, at: Date.now() };
              const holdName = unique();
              const hold = createEntry(dir, 'holds', holdName, { ...entry, mb }, tryLock);
              if (hold === undefined) {
                throw new HeavyLedgerUnavailableError('a new reservation file was locked');
              }
              let held = granted;
              return {
                ...hold,
                units: granted,
                mb,
                waitedMs: Math.round(performance.now() - started),
                shrink: async (units) => {
                  const next = Math.max(1, Math.trunc(units));
                  if (next >= held) return;
                  // Under the gate: two shrinks never publish at once, and the sweep of revisions
                  // whose hold is gone never races one.
                  const gate = await lockPath(
                    join(dir, 'gate'),
                    input.label,
                    tryLock,
                    undefined,
                    pollMs,
                  );
                  try {
                    // Re-checked under the gate: a shrink started beside this one may already
                    // hold fewer, and a shrink never widens.
                    if (next >= held) return;
                    publishRevised(
                      dir,
                      holdName,
                      JSON.stringify({ ...entry, mb: baseMb + next * unitMb }),
                    );
                    // Only once written: a failed write leaves the file, and so `held`, as it was.
                    held = next;
                  } finally {
                    gate.release();
                  }
                },
              };
            }
          } finally {
            gate.release();
          }
        }
      }
      const usedMb = holds.reduce((sum, one) => sum + one.entry.mb, 0);
      // Behind the head, the queue is held by whatever holds the head: say CPU when that is it.
      if (cpu === undefined && position > 0 && holds.length > 0) {
        const reading = input.cpu?.();
        if (reading?.busy === true) cpu = reading;
      }
      const wait: LedgerWait = {
        needMb: Math.min(baseMb + units * unitMb, capacityMb),
        usedMb,
        capacityMb,
        position: position + 1,
        queued: queue.length,
        holds: holds.map((one) => one.entry),
        ...(cpu === undefined ? {} : { cpu }),
      };
      const key = `${String(position)}|${cpu === undefined ? '' : 'cpu'}|${holds.map((one) => one.name).join(',')}`;
      if (key !== said) {
        said = key;
        input.onWait?.(wait);
      }
      const { maxWaitMs } = input;
      const left = (maxWaitMs ?? Number.POSITIVE_INFINITY) - (performance.now() - started);
      if (maxWaitMs !== undefined && left <= 0) {
        throw new HeavyWaitExpiredError({ label: input.label, maxWaitMs, wait });
      }
      await Bun.sleep(Math.min(pollMs, left));
    }
  } finally {
    ticket.release();
  }
}
