// The ledger's short line: a fixed slice of the capacity that only runs under a time limit may take,
// so a check of seconds never waits behind a gate and a gate never waits behind checks. The main line
// admits against what is left, so no stream of short runs can take from its head. The slice, the
// limit and their measurements live here; `heavy-short-run.ts` enforces the limit.
//
// On disk it is a queue of its own; its reservations stand among the others, each marked as short. A
// version without a short line reads them as any other and waits for them. It may fill the whole
// capacity in its turn: a short run counts what the main line holds past its share (`takenInShort`).

import { LOCAL_CORE_CAP } from './heavy-cores';
import { HeavyNotShortError } from './heavy-errors';
import type { LedgerEntry } from './heavy-files';
import { isShort } from './heavy-files';
import type { ReserveInput, Taken } from './heavy-ledger';
import { sumMb } from './heavy-ledger';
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

/** A run for the short line: what it asks of it, and how it is started in the main one instead. */
export interface ShortRequest {
  readonly again: string;
  readonly mb: number;
}

export interface ShortLine {
  readonly capacityMb: number;
}

export interface LedgerLines {
  /** What the main line admits. */
  readonly capacityMb: number;
  readonly short?: ShortLine;
}

/** `capacityMb` as the lines share it. */
export const ledgerLines = (capacityMb: number): LedgerLines =>
  capacityMb < MAIN_LINE_FLOOR_MB + SHORT_LINE_MB
    ? { capacityMb }
    : { capacityMb: capacityMb - SHORT_LINE_MB, short: { capacityMb: SHORT_LINE_MB } };

/**
 * The short runs, and what the main line holds past its share: an older version's, or one too big.
 * One too big that waits for nothing but short runs has the whole line kept free for it: those in
 * their places end at their limit, and new ones in their stead would keep it out for good.
 */
export const takenInShort =
  (mainMb: number) =>
  (holds: readonly LedgerEntry[], head: LedgerEntry | undefined): Taken => {
    const short = holds.filter(isShort);
    const main = holds.filter((one) => !isShort(one));
    if (main.length === 0 && head !== undefined && head.mb > mainMb) {
      return { usedMb: SHORT_LINE_MB, holds: [...short, head] };
    }
    const past = sumMb(main) - mainMb;
    return past > 0
      ? { usedMb: sumMb(short) + past, holds: [...short, ...main] }
      : { usedMb: sumMb(short), holds: short };
  };

/**
 * What a short run of `mb` asks its line for: whole places, all at once, so the line never holds more
 * runs than places. No CPU reading: it starts on a saturated machine too, and the places bound what
 * that costs. MEASURED, 8 cores at 74-89% CPU pressure, `As of 2026-12-25`: a four-thread run took
 * 17.6 s alone and 24.7 s beside three streams of short runs that never paused, 0.4 s for each run.
 */
export function shortReservation(
  input: {
    readonly mainMb: number;
    readonly line: ShortLine;
    readonly label: string;
  } & ShortRequest,
): Pick<ReserveInput, 'capacityMb' | 'unitMb' | 'units' | 'minUnits' | 'short'> {
  const { again, label, line, mainMb, mb } = input;
  if (mb > line.capacityMb) {
    throw new HeavyNotShortError({
      label,
      again,
      why: `it asks for ${String(mb)} MB and the whole line has ${String(line.capacityMb)}; it did not start`,
    });
  }
  const units = Math.ceil(mb / SHORT_PLACE_MB);
  return {
    capacityMb: line.capacityMb,
    unitMb: SHORT_PLACE_MB,
    units,
    minUnits: units,
    short: {
      again,
      taken: takenInShort(mainMb),
      unreadableMb: mainMb + line.capacityMb,
    },
  };
}

const utf8 = new TextEncoder();

/** What `printf` or the quotes would read as something else, and every control character, by its bytes. */
const octal = (text: string): string =>
  text.replace(/[\\%'\p{Cc}]/gu, (one) =>
    Array.from(utf8.encode(one), (byte) => `\\${byte.toString(8).padStart(3, '0')}`).join(''),
  );

/** A line break in a variable, with a dot after it: `$(…)` drops those at the very end. */
const SET_BREAK = `nl="$(printf '\\012.')" && `;
const BREAK = `\${nl%.}`;

/**
 * A word of the command line as a shell reads it back, on one line. `$'…'` is no answer for one with
 * a line break: dash prints it. The breaks it ends in come from `SET_BREAK`'s variable.
 */
function quoteWord(word: string): string {
  let end = word.length;
  while (word[end - 1] === '\n') end -= 1;
  const body = word.slice(0, end);
  const quoted = /\p{Cc}/u.test(body) ? `"$(printf '${octal(body)}')"` : quoteArg(body);
  return end === word.length ? quoted : `${quoted}"${BREAK.repeat(word.length - end)}"`;
}

/** The line a run was started with, less `--short`. */
export function mainLineCommand(flags: readonly string[], command: readonly string[]): string {
  const words = [...flags, '--', ...command];
  const breaks = words.some((word) => word.endsWith('\n')) ? SET_BREAK : '';
  return `${breaks}x heavy run ${words.map(quoteWord).join(' ')}`;
}
