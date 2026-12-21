# create-ultimate — boundary

Tier 6, above the tier table on purpose (`ABOVE_TABLE` in `scripts/lib/tiers.ts`): every framework
package is below it, and its only permitted import is `@ultimat3/cli` (the declared
`create-ultimate → cli` edge). `package.json` depends on `@ultimat3/cli` alone. `repro.ts` restates
core's `isJsonObject` as `isRecord` for that reason, pinned in `scripts/lib/helper-homes.ts`.

| Rule | Detail |
|---|---|
| Scope | `src/index.ts`'s `createApp`: argv in, `dispatch({ argv: ['new', ...], invocation: 'bunx create-ultimate' })` out — or, for `repro <file>`, `openRepro` (`src/repro.ts`). Nothing else. `src/bin.ts` is the `bin` |
| `repro` | reads only the bundle's `subject` (`parseReproSubject`) and its version strings; `writeNewApp` (no example slice), then the test REBUILT from the subject by `bundleReproducer`, the bundle copied to `repro/bundle.json`, and with a framework checkout `file:` overrides via `frameworkOverrides`. The bundle's own `reproducer` text is never written or run |
| `repro` vs an app named `repro` | `repro` followed by a non-flag argument opens a bundle; `repro` alone, or followed by a flag, is `x new repro` |
| Fix lines | `invocation: 'bunx create-ultimate'`, so every `fix:` `x new` writes names the command the user typed. `bunx`, never `npx`: the `bin` needs Bun |
| Output | `writeLine` from `@ultimat3/cli`, never `process.stdout.write`: with the `process.exit` in `bin.ts` that pair truncates at the 64 KB pipe buffer |
| Templates | none here — they live in `@ultimat3/cli`'s `src/templates/` |
| Prompts | never; every choice is a flag with a default |
| Errors | no codes of its own: `X_REPRO_BUNDLE_INVALID`, `X_CLI_BAD_FLAG` and everything `x new` raises are the CLI's |

Commands, from the repo root: `bun test ./packages/create-ultimate/`,
`bunx tsc --noEmit -p packages/create-ultimate/tsconfig.json`.
