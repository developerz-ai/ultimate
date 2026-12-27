// How long an entry of the ledger has stood there. The wall clock may be set while it does, so an entry
// also says how long the machine had run when it was made, which every process here reads alike. Where
// neither tells, its age is unknown: `undefined` here, and `?` in the text.

// why: one short read of a kernel file, in the middle of a check that takes locks; Bun reads no file
// synchronously.
import { readFileSync } from 'node:fs';

/** When an entry was made. `up` is absent where the system has no such file, and in an older version's. */
export interface MadeAt {
  readonly at: number;
  /** Milliseconds from the start of the machine, the time it slept included. */
  readonly up?: number;
}

export function machineUpMs(): number | undefined {
  try {
    const seconds = Number.parseFloat(readFileSync('/proc/uptime', 'utf8'));
    return Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined;
  } catch {
    return undefined;
  }
}

/** The age in milliseconds at `now`, when the machine had run for `up`. */
export function ageMsOf(entry: MadeAt, now: number, up: number | undefined): number | undefined {
  if (entry.up !== undefined && up !== undefined && up >= entry.up) return up - entry.up;
  return now >= entry.at ? now - entry.at : undefined;
}

export const ageText = (ms: number | undefined): string => {
  if (ms === undefined) return '?';
  const seconds = Math.round(ms / 1000);
  return seconds < 60
    ? `${String(seconds)}s`
    : `${String(Math.floor(seconds / 60))}m${String(seconds % 60).padStart(2, '0')}s`;
};
