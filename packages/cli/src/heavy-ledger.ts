// The machine's memory ledger: reservations weighted in MB, admitted first come, first served, every
// one a file its owner holds an flock on. A file nobody holds is dead by definition, so a holder or
// waiter killed by any signal stops counting at that instant and no take-over exists to race.
//
//   queue/<time>-<pid>-<id>   a waiter        holds/<pid>-<id>   an admitted reservation
//   gate                      the admission critical section; only the queue's head takes it
//   revised/<pid>-<id>        a shrunk hold's document, renamed in whole; the lock file never moves
//   short/                    a second ledger of the same shape: the short line (`heavy-short.ts`)
//
// A holder hands its locked descriptor to the workload, so the kernel frees a reservation only when
// the holder AND the workload are gone: killing a wrapper never frees memory its child still uses.
// Holders never wait while holding and children inherit the hold, so the ledger cannot deadlock.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { HeavyLedgerUnavailableError, HeavyWaitExpiredError } from './heavy-errors';
import type { Held, LedgerEntry, LedgerHold, Live } from './heavy-files';
import {
  createEntry,
  LEDGER_POLL_MS,
  liveEntries,
  lockPath,
  prepareLedger,
  publishRevised,
  sweepTemps,
  ticketName,
  tryLockPath,
  unique,
} from './heavy-files';
import type { TryLock } from './heavy-flock';
import type { CpuReading } from './heavy-pressure';
import { cpuAdmission } from './heavy-pressure';

export interface LedgerView {
  readonly holds: readonly LedgerHold[];
  /** Oldest first: index 0 is the next admission. */
  readonly queue: readonly LedgerEntry[];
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
  /** What others hold out of this capacity without being in this ledger, read at every check. */
  readonly beside?: () => Beside;
  /** Written into the hold: how the run inside it is started in the main line instead. */
  readonly again?: string;
  readonly onWait?: (wait: LedgerWait) => void;
}

export interface Beside {
  readonly mb: number;
  readonly holds: readonly LedgerEntry[];
}

const NOTHING_BESIDE: Beside = { mb: 0, holds: [] };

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

export const readLedger = (dir: string, tryLock: TryLock): LedgerView => ({
  holds: liveEntries(join(dir, 'holds'), tryLock, false).map((one) => ({
    ...one.entry,
    file: join(dir, 'holds', one.name),
  })),
  queue: liveEntries(join(dir, 'queue'), tryLock, false).map((one) => one.entry),
});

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
  const base = {
    pid: process.pid,
    label: input.label,
    cwd: input.cwd,
    ...(input.again === undefined ? {} : { again: input.again }),
  };
  const taken = (holds: readonly Live[]) => {
    const beside = input.beside?.() ?? NOTHING_BESIDE;
    return {
      usedMb: holds.reduce((sum, one) => sum + one.entry.mb, beside.mb),
      holds: [...holds.map((one) => one.entry), ...beside.holds],
    };
  };
  const name = ticketName(dir);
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
            const { usedMb } = taken(holds);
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
      const now = taken(holds);
      // Behind the head, the queue is held by whatever holds the head: say CPU when that is it.
      if (cpu === undefined && position > 0 && holds.length > 0) {
        const reading = input.cpu?.();
        if (reading?.busy === true) cpu = reading;
      }
      const wait: LedgerWait = {
        needMb: Math.min(baseMb + units * unitMb, capacityMb),
        ...now,
        capacityMb,
        position: position + 1,
        queued: queue.length,
        ...(cpu === undefined ? {} : { cpu }),
      };
      const key = `${String(position)}|${cpu === undefined ? '' : 'cpu'}|${now.holds.map((one) => `${String(one.pid)}-${String(one.at)}`).join(',')}`;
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
