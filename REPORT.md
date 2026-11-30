no release: nothing_ships. Four commits since v31.55.0 change only `docker/` deployment files and one `.live.test.ts`; no file a published package packs changed, so users of `@ultimat3/*` gain nothing from a bump now.

## Symptom

Weekly release-due session (2026-11-30T03 UTC) asked whether a release is needed for developerz-ai/ultimate. The question is whether someone using the published packages gets something real from a release now.

## Evidence

- `bun run scripts/release-due.ts --json` exited 0 with `"ok":true`, `"due":false`, `"reason":"nothing_ships"`, `"lastTag":"v31.55.0"`, `"stamped":"31.55.0"`, `"shipping":[]`, `"inert":4`, `"findings":[]`. Its summary: `no release due (nothing_ships): 4 commit(s) since v31.55.0, and none changes a file a published package packs`.
- `git log --oneline v31.55.0..HEAD` printed four commits: `0c02b992e chore(docker): bump pgvector/pgvector from pg17 to pg17 in /docker (#1420)`, `60de40827 chore(docker): bump nats from 2.15-alpine to 2.15-alpine in /docker (#1421)`, `b5885a2d9 chore(docker): bump distroless/cc-debian13 from 532c7a9 to 29ee707 in /docker (#1418)`, `a94fc4097 test(db): standby replay wait on a paced deadline (#1415)`.
- `git diff --stat v31.55.0..HEAD` printed exactly four changed files: `docker/Dockerfile`, `docker/docker-compose.dev.yml`, `docker/docker-compose.test.yml`, `packages/db/src/replica-position.live.test.ts` (44 insertions, 33 deletions).
- Reading that diff confirmed the three Docker changes are pin updates for runtime/test images (distroless runtime digest, NATS digest, pgvector digest) and the fourth is a deadline change in a DB-backed test file. No `package.json`, no `packages/*/src` runtime code and nothing under a package's packed files moved.
- `CHANGELOG.md` under `## [Unreleased]` still reads `Nothing yet.`
- `git rev-parse HEAD origin/main` returned the same SHA, `0c02b992e3f6b65c73dad221f1c6418bd120080b`: the tree is at the tip of main, so no stale-check finding applies.
- `data.nextLane` reported `"propose":false`, `"reason":"window_closed"`, `"windowOpensOn":"2027-02-08"`: 32.0.0 is only 20 days after 31.0.0 (2026-11-10), inside the 90-day major window, and `scripts/release.ts` would refuse it with `X_RELEASE_MAJOR_WINDOW`. No major task is due from this lane.

Captured output: `tmp/dz/artifacts/release-due.json`, `tmp/dz/artifacts/window-log.txt`, `tmp/dz/artifacts/window-stat.txt`, `tmp/dz/artifacts/window-diff.txt`.

## Root cause

No release is owed because the merged window contains no shippable change. Every commit is either a container-image pin for local/CI infrastructure or a test-only timing adjustment; none alters a file a published package packs. The release-due script's `shipping` classification is correct here, confirmed against the actual diff rather than taken on the script's count alone. The major lane is closed by the 90-day stability rule, and no first-tier security advisory or merged fix for one is present in this window, so the security exception does not apply.

## Fix

No code change, no changelog edit, no bump and no pull request. This session leaves the repository tree untouched apart from this report and captured artifacts. The Docker/test changes roll into the next release that has a shippable change.

## Verify

Run `bun run scripts/release-due.ts --json` with the audited commit `0c02b992e3f6b65c73dad221f1c6418bd120080b` checked out. A fixed (correct) system prints `"ok":true`, `"due":false`, `"reason":"nothing_ships"`, `"shipping":[]` and `"inert":4`. Run `git diff --stat v31.55.0..0c02b992e3f6b65c73dad221f1c6418bd120080b` to list only the four Docker/test files above.
