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
  {
    ids: '101-08 Sass',
    title: 'the ui effect mixins take an `fx-` prefix',
    change:
      "`t.shimmer`, `t.glow-edge` and `t.grid-texture` become `t.fx-shimmer`, `t.fx-glow-edge` and `t.fx-grid-texture`, so an app forwarding its own `shimmer` beside the tokens no longer clashes (`X_SASS_MEMBER_CLASH`); until then the fix is `hide shimmer` on the app's own `@forward` of the tokens",
    sources: [
      {
        path: 'docs/plans/2026/12/18/101-final-sweep-framework-and-apps/08-ai-and-ui.md',
        anchor: 'Park the `fx-` prefix rename on `next`',
      },
      { path: 'packages/ui/src/tokens/_effects.scss', anchor: '@mixin shimmer(' },
    ],
  },
  {
    ids: '101-05 guards',
    title: 'six promoted guards go from `warning` to `error`',
    change:
      '`fixture-in-image`, `image-excluded-import`, `internal-href`, `dialog-light-dismiss`, `motion-reduced`, `state-colour` fail the gate; set a row to "warning" in guards/shipped.json to keep reporting only',
    sources: [
      {
        path: 'packages/cli/src/templates/guard-fixture-in-image.ts',
        anchor: "severity: 'warning',",
      },
      {
        path: 'packages/cli/src/templates/guard-image-excluded-import.ts',
        anchor: "severity: 'warning',",
      },
      { path: 'packages/cli/src/templates/guard-internal-href.ts', anchor: "severity: 'warning'," },
      {
        path: 'packages/cli/src/templates/guard-dialog-light-dismiss.ts',
        anchor: "severity: 'warning',",
      },
      {
        path: 'packages/cli/src/templates/guard-motion-reduced.ts',
        anchor: "severity: 'warning',",
      },
      { path: 'packages/cli/src/templates/guard-state-colour.ts', anchor: "severity: 'warning'," },
    ],
  },
  {
    ids: '101-05 guard forks',
    title: '`focus-visible` and `unzoned-date` each close a hole',
    change:
      '`outline: none !important` is reported as a removed focus ring (X_FOCUS_VISIBLE), and a formatter passed `timeZone: undefined` or `null` is reported as unzoned (X_UNZONED_DATE); both pass today, so a green app can turn red — paint the ring back, pass an IANA zone, or state the exception as an `allow` row in guards/shipped.json',
    sources: [
      {
        path: 'packages/cli/src/templates/guard-focus-visible.ts',
        anchor: "const value = (match[2] ?? '').trim();",
      },
      { path: 'packages/cli/src/templates/guard-unzoned-date.ts', anchor: 'const ZONED = ' },
    ],
  },
  {
    ids: '#1769',
    title: '`legacy-jsx-attribute` goes from `warning` to `error`',
    change:
      'a Solid 1 camelCase DOM attribute on a native JSX tag (X_LEGACY_JSX_ATTRIBUTE) fails the gate; rename it to its lowercase spelling, or set a row to "warning" in guards/shipped.json to keep reporting only',
    sources: [
      {
        path: 'packages/cli/src/templates/guard-legacy-jsx-attribute.ts',
        anchor: "severity: 'warning',",
      },
    ],
  },
];

/** A Known-Gaps row that parks its fix on `next`: each must be the source of a row above. */
export const PARKED_ON_NEXT = /(?:planned for|waits on|refusal on|lands on|flips on) `next`/;
