// What the receipts of the `packages` shards say together (`coverage-receipt-write.ts`). `--merge`
// holds them to the whole list, because a shard judges its whole units itself: one that measured
// nothing would be green, and so would the fold, which knows only the cut units.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { renderFixShellArg } from '../../packages/core/src/error-render';
import { newestAttempts } from './coverage-attempts';
import type { Finding } from './log';

const RECEIPT = /(?:^|[\\/])shard-(\d+)-of-(\d+)\.json$/;

export interface Receipts {
  readonly ran: ReadonlySet<string>;
  /** The shards that measured nothing because the diff is prose: `1/8`. */
  readonly skipped: readonly string[];
  /** Into how many shards the units were dealt; 0 when none left a receipt. */
  readonly shards: number;
  /** Every shard of them says so. One that is silent, or ran, may have read another diff. */
  readonly prose: boolean;
}

const record = (raw: unknown): Readonly<Record<string, unknown>> =>
  typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};

const ranOf = ({ ran }: Readonly<Record<string, unknown>>): readonly string[] =>
  Array.isArray(ran) ? ran.filter((name): name is string => typeof name === 'string') : [];

/** Every receipt under `dir`, at any depth: one artifact directory per shard, its newest attempt's. */
export async function readReceipts(dir: string): Promise<Receipts> {
  const ran = new Set<string>();
  const skipped = new Set<string>();
  let shards = 0;
  let paths: readonly string[] = [];
  try {
    paths = newestAttempts([...new Bun.Glob('**/shard-*-of-*.json').scanSync({ cwd: dir })]);
  } catch {
    // No directory: no shard left anything, which is every unit unreported.
  }
  for (const path of paths) {
    const [, index = '', total = ''] = RECEIPT.exec(path) ?? [];
    try {
      const receipt = record(await Bun.file(join(dir, path)).json());
      shards = Math.max(shards, Number(total));
      if (receipt['skipped'] === 'prose') skipped.add(`${index}/${total}`);
      for (const name of ranOf(receipt)) ran.add(name);
    } catch {
      // Not a receipt: its shard's units are named below as on none.
    }
  }
  const prose = shards > 0 && skipped.size === shards && ran.size === 0;
  return { ran, skipped: [...skipped], shards, prose };
}

/** The units of `scheduled` nobody ran. A part of a cut unit is left to the fold, which names it. */
export function unreportedFindings(
  scheduled: readonly string[],
  { ran, skipped, shards }: Receipts,
): readonly Finding[] {
  const missing = scheduled.filter((name) => !name.includes('#') && !ran.has(name));
  if (missing.length === 0) return [];
  // The one that ran could not read the diff, or read another: run again, it says what the rest say.
  const apart =
    skipped.length === 0
      ? ''
      : `. ${String(skipped.length)} of ${String(shards)} shards say the diff is prose (${skipped.join(', ')}) and the others do not: re-run the packages jobs that ran, and all of them answer alike`;
  return [
    {
      code: 'X_COVERAGE_UNMEASURED',
      cause: `${String(missing.length)} unit(s) on no shard\`s receipt: ${missing.join(', ')}. No shard ran them, so no bar judged them, and a shard that measured nothing reads like one that is green${apart}`,
      fix: `bun run scripts/coverage-gate.ts --package ${renderFixShellArg(missing[0] ?? '', '<unit>')} --json   # and each other unit named, on this machine; in CI, the packages job that ran none of its units says why in its log`,
    },
  ];
}
