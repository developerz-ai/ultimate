// The machine's memory ledger: reservations weighted in MB, admitted first come, first served, every
// one a file its owner holds an flock on. A file nobody holds is dead by definition, so a holder or
// waiter killed by any signal stops counting at that instant and no take-over exists to race.
//
//   queue/<time>-<pid>-<id>   a waiter        holds/<pid>-<id>   an admitted reservation, of any line
//   queue-short/…             a waiter of the short line (`heavy-short.ts`), whose holds say so
//   gate                      the admission critical section; only the head of a queue takes it
//   joining                   held while a waiter's place is chosen and shown
//   revised/<pid>-<id>        a shrunk hold's document, renamed in whole; the lock file never moves
//
// A holder hands its locked descriptor to the workload, so the kernel frees a reservation only when
// the holder AND the workload are gone: killing a wrapper never frees memory its child still uses.
// Holders never wait while holding and children inherit the hold, so the ledger cannot deadlock.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { MadeAt } from './heavy-age';
import { machineUpMs } from './heavy-age';
import { HeavyLedgerUnavailableError, HeavyWaitExpiredError } from './heavy-errors';
import type { Held, LedgerEntry, LedgerHold, LedgerLine, Live } from './heavy-files';
import {
  createEntry,
  isShort,
  joinQueue,
  LEDGER_POLL_MS,
  liveEntries,
  lockPath,
  prepareLedger,
  publishRevised,
  QUEUES,
  sweepTemps,
  tryLockPath,
  unique,
} from './heavy-files';
import type { TryLock } from './heavy-flock';
import { isStopped } from './heavy-holders';
import type { CpuReading } from './heavy-pressure';
import { cpuAdmission } from './heavy-pressure';

export type { LedgerLine } from './heavy-files';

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
  /**
   * Give up this long after the call, the wait to join the queue included: no place is given later.
   * `0` is one attempt; unset waits for as long as it takes.
   */
  readonly maxWaitMs?: number;
  /** The CPU reading the head is judged by (`heavy-pressure.ts`); absent, CPU never holds it. */
  readonly cpu?: () => CpuReading;
  /** The short line has a share of its own beside `capacityMb`; without it, its holds count here. */
  readonly besideShort?: boolean;
  /** The short line's: its own queue, and its own reading of what the holds take from it. */
  readonly short?: {
    /** Written into the hold: how the run inside it is started in the main line instead. */
    readonly again: string;
    /** `head`: who is next in the main line. */
    readonly taken: (holds: readonly LedgerEntry[], head: LedgerEntry | undefined) => Taken;
    /** What a hold that does not parse is charged: enough that nothing here fits beside it. */
    readonly unreadableMb: number;
  };
  readonly onWait?: (wait: LedgerWait) => void;
}

/** What of the ledger's holds counts against one line. */
export interface Taken {
  readonly usedMb: number;
  readonly holds: readonly LedgerEntry[];
}

export const sumMb = (holds: readonly LedgerEntry[]): number =>
  holds.reduce((sum, one) => sum + one.mb, 0);

/** The main line has a share of its own, so a short run takes nothing from it. */
const takenInMain = (all: readonly LedgerEntry[]): Taken => {
  const holds = all.filter((one) => !isShort(one));
  return { usedMb: sumMb(holds), holds };
};

/**
 * Where no share is set aside for short runs: with one line, beside another invocation's that has two.
 * And for a run bigger than the main share, which starts when nothing else runs.
 */
const takenInBoth = (all: readonly LedgerEntry[]): Taken => ({ usedMb: sumMb(all), holds: all });

/**
 * What `maxWaitMs: 0` waits for others that join, and for a gate that another line's check has: until
 * then nothing was asked.
 */
const GATE_BUSY_MS = 1_000;
const GATE_POLL_MS = 5;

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

/** Now, by the wall clock and by one that nobody sets. */
const madeNow = (): MadeAt => {
  const up = machineUpMs();
  return { at: Date.now(), ...(up === undefined ? {} : { up }) };
};

export const readLedger = (
  dir: string,
  tryLock: TryLock,
  line: LedgerLine = 'main',
): LedgerView => ({
  holds: liveEntries(join(dir, 'holds'), tryLock, false)
    .filter((one) => isShort(one.entry) === (line === 'short'))
    .map((one) => ({ ...one.entry, file: join(dir, 'holds', one.name) })),
  queue: liveEntries(join(dir, QUEUES[line]), tryLock, false).map((one) => one.entry),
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
 * Whether a waiter is there to take its place. A suspended one (Ctrl-Z) keeps it and is passed: at the
 * head it would hold up everybody. Two that both take themselves for the head still ask one by one.
 */
const asks = (one: Live): boolean => !isStopped(one.entry.pid);

/**
 * Join the queue and return once admitted. First come, first served: only the head may admit, so a
 * big request is never starved by small ones slipping past it. The gate is held for one check at a
 * time and never across a wait, so a head that dies leaves nothing behind.
 */
export async function reserve(input: ReserveInput): Promise<Reservation> {
  const started = performance.now();
  const { dir, tryLock, capacityMb, unitMb, units, maxWaitMs } = input;
  const baseMb = input.baseMb ?? 0;
  // A NaN passes `??` and would turn the wait into a spin on the ledger directory.
  const pollMs = Number.isFinite(input.pollMs) ? (input.pollMs as number) : LEDGER_POLL_MS;
  prepareLedger(dir);
  const base = {
    pid: process.pid,
    label: input.label,
    cwd: input.cwd,
    ...(input.short === undefined ? {} : { again: input.short.again }),
  };
  const line: LedgerLine = input.short === undefined ? 'main' : 'short';
  const shared = input.besideShort === true && baseMb + unitMb <= capacityMb;
  const takenIn = input.short?.taken ?? (shared ? takenInMain : takenInBoth);
  const unreadableMb = input.short?.unreadableMb ?? capacityMb;
  const taken = (sweep: boolean): Taken =>
    takenIn(
      liveEntries(join(dir, 'holds'), tryLock, sweep, unreadableMb).map((one: Live) => one.entry),
      line === 'main'
        ? undefined
        : liveEntries(join(dir, QUEUES.main), tryLock, false).find(asks)?.entry,
    );
  const ticket = await joinQueue(
    dir,
    line,
    { ...base, mb: baseMb + units * unitMb, ...madeNow() },
    tryLock,
    maxWaitMs === undefined ? undefined : started + (maxWaitMs === 0 ? GATE_BUSY_MS : maxWaitMs),
  );
  const needMb = Math.min(baseMb + units * unitMb, capacityMb);
  if (ticket === 'over') {
    // It stood nowhere, so it would have been the next to join.
    const last = liveEntries(join(dir, QUEUES[line]), tryLock, false).length + 1;
    const wait = { needMb, ...taken(false), capacityMb, position: last, queued: last };
    throw new HeavyWaitExpiredError({ label: input.label, maxWaitMs: maxWaitMs ?? 0, wait });
  }
  if (ticket === undefined) throw new HeavyLedgerUnavailableError('a new queue file was locked');
  const minUnits = input.minUnits ?? 1;
  let said = '';
  /** When the head started waiting on CPU alone: `CPU_WAIT_LIMIT_MS` is counted from here. */
  let cpuBlockedAt: number | undefined;
  try {
    for (;;) {
      let cpu: CpuReading | undefined;
      /** The other line's check has the gate, for as long as it reads a directory. */
      let gateBusy = false;
      const queue = liveEntries(join(dir, QUEUES[line]), tryLock, true);
      const place = queue.findIndex((one) => one.name === ticket.name);
      if (place === -1) throw new HeavyLedgerUnavailableError(`${dir} was removed mid-wait`);
      // Of those before it, up to the first that is there: a long queue is not asked to its end.
      const isHead = !queue.slice(0, place).some(asks);
      let now = taken(isHead);
      if (isHead) {
        const gate = tryLockPath(join(dir, 'gate'), input.label, tryLock);
        gateBusy = gate === undefined;
        if (gate !== undefined) {
          try {
            sweepTemps(dir, Date.now());
            // Re-read under the gate: an admission may have landed since the read above.
            now = taken(true);
            const { usedMb } = now;
            const granted = unitsThatFit({ capacityMb, usedMb, unitMb, units, minUnits, baseMb });
            const reading = granted > 0 ? input.cpu?.() : undefined;
            const at = performance.now();
            const verdict = cpuAdmission({
              reading,
              running: now.holds.length,
              blockedMs: cpuBlockedAt === undefined ? 0 : at - cpuBlockedAt,
            });
            if (granted > 0 && verdict === 'wait') {
              cpuBlockedAt ??= at;
              cpu = reading;
            } else cpuBlockedAt = undefined;
            // Over is over, also with a place to give; `0` has no time, and its one attempt is this.
            const over = maxWaitMs !== undefined && maxWaitMs > 0 && at - started >= maxWaitMs;
            if (granted > 0 && verdict === 'admit' && !over) {
              const mb = baseMb + granted * unitMb;
              const entry = { ...base, ...madeNow() };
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
      // Behind the head, the queue is held by whatever holds the head: say CPU when that is it.
      if (cpu === undefined && !isHead && now.holds.length > 0) {
        const reading = input.cpu?.();
        if (reading?.busy === true) cpu = reading;
      }
      const wait: LedgerWait = {
        needMb,
        ...now,
        capacityMb,
        position: place + 1,
        queued: queue.length,
        ...(cpu === undefined ? {} : { cpu }),
      };
      const key = `${String(place)}|${cpu === undefined ? '' : 'cpu'}|${now.holds.map((one) => `${String(one.pid)}-${String(one.at)}`).join(',')}`;
      if (key !== said) {
        said = key;
        input.onWait?.(wait);
      }
      const left = (maxWaitMs ?? Number.POSITIVE_INFINITY) - (performance.now() - started);
      if (maxWaitMs !== undefined && left <= (gateBusy && maxWaitMs === 0 ? -GATE_BUSY_MS : 0)) {
        throw new HeavyWaitExpiredError({ label: input.label, maxWaitMs, wait });
      }
      await Bun.sleep(gateBusy ? Math.min(pollMs, GATE_POLL_MS) : Math.min(pollMs, left));
    }
  } finally {
    ticket.release();
  }
}
