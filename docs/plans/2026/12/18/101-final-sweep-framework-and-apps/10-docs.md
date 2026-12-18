# 10 — Docs

> Part of [`overview.md`](overview.md). Depends on: 02–08. Tier: n/a. Sweep 4, agent Z (`docs-author`).

## Files to change
| File | Change |
|---|---|
| `packages/effects/{README,CLAUDE}.md` | 65 / 29 lines for 40 source files: public API per export |
| `packages/ui/CLAUDE.md`, `packages/cli/README.md`, `packages/{pwa,admin}/CLAUDE.md`, `packages/create-ultimate/*.md` | catch up with source (cli README last edited 2026-11-28, source 2026-12-16) |
| `packages/{money,flags,time,mail,manifest,cache}/README.md` | untouched since 2026-11-10..19; check every export against `src/index.ts` |
| `packages/entity/README.md:306` | documents `findById` on the `db` handle, which lacks it |
| `wiki/` | one section each: pool reserve, `withLimiter`, webhook schemes, `oidcLogin`, guard `allow`, `x upgrade --plan`, kustomize emit, `x retire`, `x env --contract`, agent overrides, keyed locks (`lockKey`) with a worked example |
| `wiki/Known-Gaps.md` | close rows this plan ships |
| `CHANGELOG.md` + `wiki/Upgrading.md` | coordinator only, move together (`bun run changelog-check`) |

## Done when
- `bun run scripts/claude-md-size.ts`, `bun run scripts/guards-doc.ts --check`, `bun run verify` green.
