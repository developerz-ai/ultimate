// The ledger's short line: a fixed slice of the capacity that only runs under a time limit may take,
// so a check of seconds never waits behind a gate and a gate never waits behind checks. The main line
// admits against what is left, so no stream of short runs can take from its head. The slice, the
// limit and their measurements live here; `heavy-short-run.ts` enforces the limit.
//
// On disk it is a second ledger in `short/`, of the same shape. A version without a short line reads
// neither it nor any difference in the main line's files, and may fill the whole capacity: a short
// run counts what the main line holds past its share, and waits for it (`besideShort`).

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { LOCAL_CORE_CAP } from './heavy-cores';
import { HeavyNotShortError } from './heavy-errors';
import { liveEntries } from './heavy-files';
import type { TryLock } from './heavy-flock';
import type { Beside, ReserveInput } from './heavy-ledger';
import { TEST_RUN_BASE_MB, TEST_WORKER_PEAK_MB } from './heavy-weights';
import { quoteArg } from './shell-quote';

/** Running time, from the command's start; the wait for a place is not counted. */
export const SHORT_LIMIT_MS = 60_000;

/**
 * What one short run reserves, and how many run at once. MEASURED, whole-tree RSS every 50 ms,
 * 8 cores / 31 GB, Bun 1.5.0, `As of 2026-12-25`, with ten agents on the machine (load 20-30):
 *
 *   | check in this repository                       | peak           | wall    |
 *   |------------------------------------------------|----------------|---------|
 *   | `tsc -p` of one package                        | 143-277 MB     | 1-3 s   |
 *   | `bun test` of 1, 3, 6 files                    | 88, 231, 529 MB | 2-11 s |
 *   | `bun run boundaries`                           | 683 MB         | 7-10 s  |
 *   | `tsc -p .` in `examples/dummy`, from cold      | 1,858-2,383 MB | 34-42 s |
 *   | `biome check`, five files or a whole package   | 2,217-2,227 MB | 16-44 s |
 *
 * One place holds each of the first three; the whole line holds one of the last two, which say so
 * with `--mb`.
 */
export const SHORT_PLACE_MB = 832;
export const SHORT_PLACES = 3;
export const SHORT_LINE_MB = SHORT_PLACE_MB * SHORT_PLACES;

/**
 * The least the main line keeps: its widest ordinary run, a batch of tests at the local core cap. A
 * capacity that cannot give the slice and keep this has one line, as before there were two. That is
 * from 8,320 MB: the machine above keeps 13,549 of 16,045 MB, a 24 GB host has two lines, a 16 GB one not.
 */
export const MAIN_LINE_FLOOR_MB = TEST_RUN_BASE_MB + LOCAL_CORE_CAP * TEST_WORKER_PEAK_MB;

/** A run for the short line, and how it is started in the main one instead. */
export interface ShortRequest {
  readonly again: string;
}

export interface ShortLine {
  readonly dir: string;
  readonly capacityMb: number;
}

export interface LedgerLines {
  /** What the main line admits. */
  readonly capacityMb: number;
  readonly short?: ShortLine;
}

/** `capacityMb` as the lines share it. */
export const ledgerLines = (dir: string, capacityMb: number): LedgerLines =>
  capacityMb < MAIN_LINE_FLOOR_MB + SHORT_LINE_MB
    ? { capacityMb }
    : {
        capacityMb: capacityMb - SHORT_LINE_MB,
        short: { dir: join(dir, 'short'), capacityMb: SHORT_LINE_MB },
      };

/** What the main line holds past its share: an older version's admission, or a run too big for it. */
const besideShort = (dir: string, mainMb: number, tryLock: TryLock): Beside => {
  // A hold that does not parse is charged everything, as the main line's own admission does.
  const holds = liveEntries(join(dir, 'holds'), tryLock, false, mainMb + SHORT_LINE_MB);
  const mb = holds.reduce((sum, one) => sum + one.entry.mb, 0) - mainMb;
  return mb > 0 ? { mb, holds: holds.map((one) => one.entry) } : { mb: 0, holds: [] };
};

/**
 * What a short run of `mb` asks its line for: whole places, all at once, so the line never holds more
 * runs than places. No CPU reading: it starts on a saturated machine too, and the places bound what
 * that costs. MEASURED, 8 cores at 74-89% CPU pressure, `As of 2026-12-25`: a four-thread run took
 * 17.6 s alone and 24.7 s beside three streams of short runs that never paused, 0.4 s for each run.
 */
export function shortReservation(
  input: {
    readonly dir: string;
    readonly mainMb: number;
    readonly line: ShortLine;
    readonly label: string;
    readonly mb: number;
    readonly tryLock: TryLock;
  } & ShortRequest,
): Pick<ReserveInput, 'dir' | 'capacityMb' | 'unitMb' | 'units' | 'minUnits' | 'beside' | 'again'> {
  const { again, dir, label, line, mainMb, mb, tryLock } = input;
  if (mb > line.capacityMb) {
    throw new HeavyNotShortError({
      label,
      again,
      why: `it asks for ${String(mb)} MB and the whole line has ${String(line.capacityMb)}; it did not start`,
    });
  }
  const units = Math.ceil(mb / SHORT_PLACE_MB);
  return {
    dir: line.dir,
    capacityMb: line.capacityMb,
    unitMb: SHORT_PLACE_MB,
    units,
    minUnits: units,
    beside: () => besideShort(dir, mainMb, tryLock),
    again,
  };
}

/** A word of the command line as a shell reads it back; one with a line break needs `$'…'`. */
const quoteWord = (word: string): string =>
  /\p{Cc}/u.test(word)
    ? `$'${word.replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'`
    : quoteArg(word);

/** The line a run was started with, less `--short`. */
export const mainLineCommand = (flags: readonly string[], command: readonly string[]): string =>
  ['x heavy run', ...flags, '--', ...command]
    .map((word, at) => (at === 0 ? word : quoteWord(word)))
    .join(' ');
