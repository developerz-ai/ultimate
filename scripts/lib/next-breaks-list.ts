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
    ids: 'json() operand',
    title: 'a string on a `json()` column is only that string',
    change:
      "`andWhere('settings', 'eq', JSON.stringify(value))` finds rows that hold that very string and no longer the value it spells; 33.x logs `entity.json.text_operand` once per column, so search for every such call and pass the value itself, on 33.x already. Two values cannot stand by themselves there: JSON's `null` is `{ toJSON: () => null }`, on 34 too, and a string that is JSON text, such as `'5'`, is `{ toJSON: () => '5' }` on 33.x and `'5'` once you are on 34",
    sources: [
      {
        path: 'packages/entity/src/json-operand.ts',
        anchor: 'Removed in 34.0.0: a string is then only that string.',
      },
    ],
    removes: [{ path: 'packages/entity/src/json-operand.ts', symbol: 'spelledBy' }],
  },
  {
    ids: 'seed null key',
    title: 'a seed whose key holds a `null` and matches two rows is refused',
    change:
      '33.x keeps the row with the lowest id up to date and logs `entity.seed.two_rows` with both; where that one is soft-deleted it writes neither and logs nothing. Remove the other row before you upgrade',
    sources: [
      { path: 'packages/entity/src/seed-null-key.ts', anchor: '34.0.0 refuses such a seed' },
    ],
    removes: [{ path: 'packages/entity/src/seed-null-key.ts', symbol: 'sayTwoRows' }],
  },
  {
    ids: 'json() unset key',
    title: 'a key that is `undefined` in a filter on a `json()` column is refused',
    change:
      "`andWhere('settings', 'contains', { theme, lang: undefined })` is `X_INVARIANT_VIOLATED`, where 33.x leaves the key out, asks for less than it looks and logs `entity.json.unset_key` once per column; leave the key out yourself, `{ theme, ...(lang === undefined ? {} : { lang }) }`, or write `null` where JSON's null is meant",
    sources: [
      {
        path: 'packages/entity/src/json-operand.ts',
        anchor: 'Removed in 34.0.0: such a key is then refused, as every other loss is.',
      },
    ],
    removes: [{ path: 'packages/entity/src/json-operand.ts', symbol: 'isUnset' }],
  },
  {
    ids: 't.email',
    title: '`t.email` refuses one inbox written many ways',
    change:
      '`x<me@a.com>`, a list, a `(comment)` or quotes, so any of `()<>[]:;,\\"`, is `string.format` where 33.x takes it, in a form and in a row that is read through the schema; find the rows first, `select id, email from users where email ~ \'[][()<>:;,\\\\"]\'`, and until then give the forms `t.email.pattern(...)` as the README of `@ultimat3/schema` has it',
    sources: [
      { path: 'packages/schema/src/validators.ts', anchor: '// The next major refuses `()<>[]:;,' },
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
  {
    ids: '101-07 preStop',
    title: 'the emitted worker `preStop` runs `x retire --wait`',
    change:
      "both Helm charts and `x deploy --method kustomize` replace the inline `bun -e` loop with `bun node_modules/@ultimat3/cli/src/bin.ts retire --wait --timeout <n>s`, which exits 1 at the bound instead of ending silently; the loop needs only `bun` in the image, so an image older than 32.2.0 (a rollback's re-emit) or one without the CLI at that path loses its retire, and its held jobs are cut at the drain budget",
    sources: [
      {
        path: 'docs/ops/07-deploy-contract.md',
        anchor: 'The chart moves to `x retire` in a later major, not before',
      },
      {
        path: 'packages/cli/src/templates/scaffold-kustomize-objects.ts',
        anchor: 'export const workerPreStop = ',
      },
    ],
  },
  {
    ids: '101-07 manifests',
    title: '`x deploy verify --manifests` findings join the verdict',
    change:
      'a probe the app does not serve (X_DEPLOY_PROBE_PATH) and a worker `preStop` written by hand (X_DEPLOY_PRESTOP_INLINE) fail the command instead of riding in `data.warnings`; fix the manifests while they are warnings',
    sources: [
      {
        path: 'packages/cli/src/deploy-probes.ts',
        anchor: 'manifests already carry such a probe, which waits for the next major',
      },
    ],
  },
  {
    ids: '#1874',
    title: '`JobExecution.cancelled` goes: the outcome says it',
    change:
      "`executeJob()` answers `outcome: 'cancelled'` for a run cancelled after a step with a compensator, where 33.x answers `'interrupted'` beside `cancelled: true`; code that reads the field reads the outcome",
    sources: [
      { path: 'packages/jobs/src/execute-result.ts', anchor: 'readonly cancelled?: true;' },
    ],
    removes: [{ path: 'packages/jobs/src/execute-result.ts', symbol: 'cancelled' }],
  },
  {
    ids: '#1888',
    title: '`contract-diff` refuses what 33.x lets pass and announces',
    change:
      "a query whose rows gain or lose an entity row or a date, a break in what a record of those rows holds, one that answers one row instead of a list, an action whose body turned into `{ data, records }`, and an `enum` of an input that gained a word another variant of its union may take: the step prints them on 33.x and fails on them; raise your app's own major with the change, or take it back",
    sources: [
      { path: 'packages/manifest/src/diff-change.ts', anchor: 'export const deferred = ' },
      {
        path: 'packages/manifest/src/diff-input-passed.ts',
        anchor: 'What 33.2.0 asked of an input before it called a change breaking',
      },
    ],
  },
  {
    ids: 'audit index',
    title: '`SQL_ADMIN_AUDIT_RETENTION_INDEX` leaves `@ultimat3/admin/audit-retention`',
    change:
      "importing it stops compiling; `prepareAdminAuditRetention(client)` builds the index, a large table's beside its writes, and the boot calls it since 33.6.0",
    sources: [
      {
        path: 'packages/admin/src/audit-retention.ts',
        anchor: 'export const SQL_ADMIN_AUDIT_RETENTION_INDEX =',
      },
    ],
    removes: [
      {
        path: 'packages/admin/src/audit-retention.ts',
        symbol: 'SQL_ADMIN_AUDIT_RETENTION_INDEX',
      },
    ],
  },
  {
    ids: 'nested tenant',
    title: 'a transaction for another tenant inside an open one is refused',
    change:
      '`withTransaction` for one tenant, or under `crossTenant()`, inside one opened for another tenant or for none throws `X_DB_TENANT_CHANGED`, with and without `database.rowSecurity`, where 33.x runs it and logs `db.transaction.tenant_changed` with the place, once for each; open the tenant transaction outermost, one after the other, and give an admin action over an org `savesAsItGoes: true`',
    sources: [
      {
        path: 'packages/db/src/transaction-settings.ts',
        anchor: '34.0.0 throws what is logged here.',
      },
    ],
    removes: [{ path: 'packages/db/src/transaction-settings.ts', symbol: 'sayTenantChange' }],
  },
];

/** A Known-Gaps row that parks its fix on `next`: each must be the source of a row above. */
export const PARKED_ON_NEXT = /(?:planned for|waits on|refusal on|lands on|flips on) `next`/;
