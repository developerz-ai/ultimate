# 11 — Release

> Part of [`overview.md`](overview.md). Depends on: 01–10 merged. Tier: n/a. Coordinator only. Owner ruling: release without asking.

## Steps
1. `git pull` on `main`; `bun run verify`; `bun run scripts/reference-app-gate.ts`.
2. Minor bump (no break on `main`): `bun run scripts/release.ts --check <version>`, release PR per [`PUBLISHING.md`](../../../../../../PUBLISHING.md); annotated tag (`git tag -a`).
3. Confirm with the commands in `CLAUDE.md` § facts: `npm view @ultimat3/core version`, attestations, `gh release view v<version>`.
4. `git push origin origin/main:next` only if `next` is a strict ancestor; else the 01 action-2 merge again.

## Done when
- `bun run scripts/registry-audit.ts --json` reports every workspace on npm at the new version, attested.
