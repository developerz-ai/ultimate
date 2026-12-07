// Every break parked for `next` (wiki/Stability.md), one row each, with the plan and ledger lines
// that parked it. Anchors, not line numbers: `scripts/next-breaks.ts` resolves each to `file:line`
// on every run and refuses one that no longer matches exactly one line.

/** A line that records the break: `anchor` is a substring of exactly one line of `path`. */
export interface BreakSource {
  readonly path: string;
  readonly anchor: string;
}

/** A declaration the break deletes: `symbol` is declared in `path`, where its `@deprecated` sits. */
export interface RemovedSymbol {
  readonly path: string;
  readonly symbol: string;
}

export interface ParkedBreak {
  /** The plan item ids that name it, as the plans spell them. */
  readonly ids: string;
  readonly title: string;
  /** What changes for an app the day `next` merges. */
  readonly change: string;
  readonly sources: readonly BreakSource[];
  /**
   * What it deletes. Every source comment that promises a removal at the next major must be one
   * of these (`X_NEXT_BREAK_UNPARKED`); one with no tag yet is reported as owed one.
   */
  readonly removes?: readonly RemovedSymbol[];
}

export const KNOWN_GAPS = 'wiki/Known-Gaps.md';

/** The title of the one tracking issue; `gh issue list --search` finds it by this, exactly. */
export const NEXT_TRACKING_TITLE = 'next: every break parked for the major window';

export const PARKED_BREAKS: readonly ParkedBreak[] = [
  {
    ids: '#1473',
    title: '`statementTables` leaves `@ultimat3/testing`',
    change:
      'importing it from `@ultimat3/testing` stops compiling; `@ultimat3/db` is its one home since #1473',
    sources: [
      {
        path: 'packages/testing/src/index.ts',
        anchor: "export { statementTables } from '@ultimat3/db';",
      },
    ],
  },
];

/** A Known-Gaps row that parks its fix on `next`: each must be the source of a row above. */
export const PARKED_ON_NEXT = /(?:planned for|waits on|refusal on|lands on|flips on) `next`/;
