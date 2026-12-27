// What each `coverage-gate.ts --shard` leaves beside its parts: a receipt of the units it ran.
// `--merge` holds the receipts to the whole list, because a shard judges its whole units itself:
// one that measured nothing would be green, and so would the fold, which knows only the cut units.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { renderFixShellArg } from '@ultimat3/core';
import type { Finding } from './log';

const SHARD = /^(\d+)\/(\d+)$/;
const RECEIPTS = '**/shard-*-of-*.json';

/**
 * Written red or green: a unit whose suite failed RAN, and its shard says what was wrong with it. A
 * shard that never came this far leaves none, and every unit of it is then on nobody's.
 */
export const writeReceipt = (
  dir: string,
  shard: string,
  ran: readonly string[],
): Promise<number> => {
  const [, index = '', total = ''] = SHARD.exec(shard.trim()) ?? [];
  return Bun.write(join(dir, `shard-${index}-of-${total}.json`), JSON.stringify({ shard, ran }));
};

const ranOf = (raw: unknown): readonly string[] => {
  const ran = (raw as { readonly ran?: unknown } | null)?.ran;
  return Array.isArray(ran) ? ran.filter((name): name is string => typeof name === 'string') : [];
};

/** Every unit on a receipt under `dir`, at any depth: one artifact directory per shard and attempt. */
export async function readReceipts(dir: string): Promise<ReadonlySet<string>> {
  const ran = new Set<string>();
  let paths: string[];
  try {
    paths = [...new Bun.Glob(RECEIPTS).scanSync({ cwd: dir })];
  } catch {
    // No directory: no shard left anything, which is every unit unreported.
    return ran;
  }
  for (const path of paths) {
    try {
      for (const name of ranOf(await Bun.file(join(dir, path)).json())) ran.add(name);
    } catch {
      // Not a receipt: its shard's units are named below as on none.
    }
  }
  return ran;
}

/** The units of `scheduled` nobody ran. A part of a cut unit is left to the fold, which names it. */
export function unreportedFindings(
  scheduled: readonly string[],
  ran: ReadonlySet<string>,
): readonly Finding[] {
  const missing = scheduled.filter((name) => !name.includes('#') && !ran.has(name));
  if (missing.length === 0) return [];
  return [
    {
      code: 'X_COVERAGE_UNMEASURED',
      cause: `${String(missing.length)} unit(s) on no shard\`s receipt: ${missing.join(', ')}. No shard ran them, so no bar judged them, and a shard that measured nothing reads like one that is green`,
      fix: `bun run scripts/coverage-gate.ts --package ${renderFixShellArg(missing[0] ?? '', '<unit>')} --json   # and each other unit named, on this machine; in CI, the packages job that ran none of its units says why in its log`,
    },
  ];
}
