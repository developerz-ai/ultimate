# 08 — Agent per-run overrides; Sass member clash

> Part of [`overview.md`](overview.md). Depends on: 02. Tier: 4. Sweep 2, agents L, M.

## Files to change
- `packages/ai/src/agent.ts` (L) — a run accepts overrides of the declared agent, each bounded by the declaration (a run may narrow, never widen): `tools` subset, `model` from the declared allowed set, `maxTurns`/`maxTokens` ≤ declared, `budget.costPerRun` cap (`Money`, refused over cap with the existing budget code). Deferred tool (tool result arrives later, run resumes) only if it fits as a `job` handle the run awaits — else drop it and record why in the slice PR. Agent evals: reuse the existing `eval` step suffix, no new runner.
- `packages/ui/src/tokens/_index.scss:7`, `_effects.scss:66` (M) — no rename on `main`. `packages/cli/src/prerender*` maps Sass "two members named X" failures to one `X_SASS_MEMBER_CLASH` (new, `cli`) naming both definitions and the fix: rename the app's mixin, or `hide shimmer` on the app's own `@forward` of the tokens (`@use` takes no `hide`), instead of dozens of `X_PRERENDER_FAILED` + `X_CLI_UNEXPECTED`. Park the `fx-` prefix rename on `next` (`scripts/lib/next-breaks-list.ts` row) with its codemod.

## Coordinator, after this sweep merges
- Refresh the parked-breaks tracker with the new Sass rename row: `bun run scripts/next-breaks.ts` (moved here from 01: 01 runs before this row exists).

## Tests
- `bun test ./packages/ai/src/agent-overrides.test.ts` — narrowing accepted, widening refused, cost cap refuses.
- `bun test ./packages/cli/src/prerender-sass-clash.test.ts` — app mixin `shimmer` forwarded beside tokens → one finding.

## Done when
- One downstream app's gaps doc items for agents (tool subset, model, bounds, cost) map to this API (12 deletes its gateway workaround).
- `bun run verify` green.
