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
  const names = ran.filter((name): name is string => typeof name === 'string');
  const prose = skipped === 'prose';
  // It measured nothing and names what it measured: neither can be believed.
  if (prose && ran.length > 0) return undefined;
  return { index: Number(index), total: Number(total), prose, ran: names };
}

/** Exactly one receipt of each shard of one split, or what is not so. */
function gapsOf(receipts: readonly Receipt[]): readonly string[] {
  const totals = [...new Set(receipts.map(({ total }) => total))].sort((a, b) => a - b);
  const [total] = totals;
  if (total === undefined) return ['none of any shard'];
  if (totals.length > 1) return [`of splits into ${totals.join(' and into ')}`];
  const of = ` of shard `;
  const gaps: string[] = [];
  const strangers: string[] = [];
  const counts = new Map<number, number>();
  for (const { index } of receipts) counts.set(index, (counts.get(index) ?? 0) + 1);
  // From one that is there to the next, and never shard by shard: the total is what a file name says.
  let next = 1;
  const missing = (before: number): void => {
    const last = before - 1;
    if (last >= next)
      gaps.push(
        `none${of}${last === next ? '' : `${String(next)}/${String(total)} to `}${String(last)}/${String(total)}`,
      );
  };
  for (const [at, count] of [...counts].sort(([a], [b]) => a - b)) {
    if (at < 1 || at > total) {
      strangers.push(`${of.trimStart()}${String(at)}/${String(total)}, which is none`);
      continue;
    }
    missing(at);
    if (count > 1) gaps.push(`${String(count)}${of}${String(at)}/${String(total)}`);
    next = at + 1;
  }
  missing(total + 1);
  return [...gaps, ...strangers];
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

/** The run whose receipts are read; `null` outside of one. Digits, so it is spliced as they are. */
const thisRun = (): string | null => /^\d+$/.exec(Bun.env['GITHUB_RUN_ID'] ?? '')?.[0] ?? null;

/**
 * What the receipts leave open: a shard that is on none, and the units of `scheduled` nobody ran. A
 * part of a cut unit is left to the fold, which names it.
 */
export function unreportedFindings(
  scheduled: readonly string[],
  { ran, skipped, shards, gaps }: Receipts,
  run: string | null = thisRun(),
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
    run === null
      ? 'gh run list -w ci.yml -L 5   # then gh run rerun with the id of that run and no --failed: all jobs'
      : `gh run rerun ${run}   # all jobs, never --failed`;
  const alone = `bun run scripts/coverage-gate.ts --package ${renderFixShellArg(missing[0] ?? '', '<unit>')} --json   # and each other unit named, on this machine; in CI, the packages job that ran none of its units says why in its log`;
  return [
    {
      code: 'X_COVERAGE_UNMEASURED',
      cause: says.join('. '),
      // A shard's receipt that is missing is written by no command on this machine.
      fix: apart || gaps.length > 0 ? again : alone,
    },
  ];
}
