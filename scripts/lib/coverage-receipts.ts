// What the receipts of the `packages` shards say together: what was measured, over the whole list of
// units (`coverage-receipt-write.ts`). A shard judges its whole units itself, so one that measured
// nothing would be green, and so would the fold, which knows only the cut units. That every shard ended
// well is not theirs to say: ci.yml asks GitHub, beside the merge.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { renderFixShellArg } from '../../packages/core/src/error-render';
import { newestDocuments } from './coverage-attempts';
import type { Finding } from './log';

const RECEIPT = /(?:^|[\\/])shard-(\d+)-of-(\d+)\.json$/;

export interface Receipts {
  readonly ran: ReadonlySet<string>;
  /** The shards that measured nothing because the diff is prose: `1/8`. */
  readonly skipped: readonly string[];
  /** Into how many shards the units were dealt; 0 when none left a receipt. */
  readonly shards: number;
  /** What keeps them from being exactly one of each shard of one split, in words. */
  readonly gaps: readonly string[];
  /** They are that, and every one says that the diff is prose: there is nothing to fold. */
  readonly prose: boolean;
}

interface Receipt {
  readonly index: number;
  readonly total: number;
  readonly prose: boolean;
  readonly ran: readonly string[];
}

/** One receipt, or undefined for a file that says neither what was run nor why nothing was. */
async function receiptAt(dir: string, path: string): Promise<Receipt | undefined> {
  const [, index, total] = RECEIPT.exec(path) ?? [];
  if (index === undefined) return undefined;
  let raw: unknown;
  try {
    raw = await Bun.file(join(dir, path)).json();
  } catch {
    return undefined;
  }
  const { ran, skipped } = (typeof raw === 'object' && raw !== null ? raw : {}) as Readonly<
    Record<string, unknown>
  >;
  if (!Array.isArray(ran)) return undefined;
  return {
    index: Number(index),
    total: Number(total),
    prose: skipped === 'prose',
    ran: ran.filter((name): name is string => typeof name === 'string'),
  };
}

/** Exactly one receipt of each shard of one split, or what is not so. */
function gapsOf(receipts: readonly Receipt[]): readonly string[] {
  const totals = [...new Set(receipts.map(({ total }) => total))].sort((a, b) => a - b);
  const [total] = totals;
  if (total === undefined) return ['none of any shard'];
  if (totals.length > 1) return [`of splits into ${totals.join(' and into ')}`];
  const count = (at: number): number => receipts.filter(({ index }) => index === at).length;
  const strangers = receipts.filter(({ index }) => index < 1 || index > total);
  return [
    ...Array.from({ length: total }, (_, at) => at + 1).flatMap((at) =>
      count(at) === 1
        ? []
        : [
            `${count(at) === 0 ? 'none' : String(count(at))} of shard ${String(at)}/${String(total)}`,
          ],
    ),
    ...strangers.map(({ index }) => `of shard ${String(index)}/${String(total)}, which is none`),
  ];
}

/** Every receipt under `dir`, at any depth: one artifact directory per shard, its newest attempt's. */
export async function readReceipts(dir: string): Promise<Receipts> {
  const read = await Promise.all(newestDocuments(dir).map((path) => receiptAt(dir, path)));
  const receipts = read.filter((one): one is Receipt => one !== undefined);
  const gaps = gapsOf(receipts);
  return {
    ran: new Set(receipts.flatMap(({ ran }) => ran)),
    skipped: receipts
      .filter(({ prose }) => prose)
      .map(({ index, total }) => `${String(index)}/${String(total)}`),
    shards: Math.max(0, ...receipts.map(({ total }) => total)),
    gaps,
    prose: gaps.length === 0 && receipts.every(({ prose }) => prose),
  };
}

/** The run whose receipts are read; none on this machine. Digits, so it is spliced as they are. */
const thisRun = (): string | undefined => /^\d+$/.exec(Bun.env['GITHUB_RUN_ID'] ?? '')?.[0];

/**
 * What the receipts leave open: a shard that is on none, and the units of `scheduled` nobody ran. A
 * part of a cut unit is left to the fold, which names it.
 */
export function unreportedFindings(
  scheduled: readonly string[],
  { ran, skipped, shards, gaps }: Receipts,
  run: string | undefined = thisRun(),
): readonly Finding[] {
  const missing = scheduled.filter((name) => !name.includes('#') && !ran.has(name));
  if (missing.length === 0 && gaps.length === 0) return [];
  // One could not read the diff and ran, and every one of them is green: the failed jobs alone, which
  // is the merge, would fold these receipts again.
  const apart = skipped.length > 0 && gaps.length === 0;
  const says = [
    ...(gaps.length === 0
      ? []
      : [`the shards\` receipts are not one of each shard: ${gaps.join(', ')}`]),
    ...(missing.length === 0
      ? []
      : [
          `${String(missing.length)} unit(s) on no shard\`s receipt: ${missing.join(', ')}. No shard ran them, so no bar judged them, and a shard that measured nothing reads like one that is green`,
        ]),
    ...(apart
      ? [
          `${String(skipped.length)} of ${String(shards)} shards say the diff is prose (${skipped.join(', ')}) and the others ran`,
        ]
      : []),
  ];
  const again =
    run === undefined
      ? 'gh run list -w ci.yml -L 5   # then gh run rerun with the id of that run and no --failed: all jobs'
      : `gh run rerun ${run}   # all jobs, never --failed`;
  const alone = `bun run scripts/coverage-gate.ts --package ${renderFixShellArg(missing[0] ?? '', '<unit>')} --json   # and each other unit named, on this machine; in CI, the packages job that ran none of its units says why in its log`;
  return [
    {
      code: 'X_COVERAGE_UNMEASURED',
      cause: says.join('. '),
      fix: apart || missing.length === 0 ? again : alone,
    },
  ];
}
