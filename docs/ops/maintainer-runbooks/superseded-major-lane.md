# A superseded major has no maintenance lane

**`SECURITY.md` promises a superseded major six months of security patches, and a patch needs somewhere
to go: `release/<N>.x` on origin, `maint-<N>` on npm.** Nothing cuts them when the next major ships.
npm's trusted publisher publishes and moves no dist-tag, so a person with npm 2FA does it.

## Notice

| Signal | Command | Owed when |
|---|---|---|
| every lane at once | `bun run scripts/release-maint.ts --check --json` | `X_MAINT_LANE_ABSENT` names the major; `X_MAINT_LANE_EXPIRED` one to close |
| one major's plan | `bun run scripts/release-maint.ts --major <N> --dry-run --json` | `.data.steps[]` holds a `pending` step |

The weekly `release-due` checkup asks the first. Right after a major, ask it by hand.

## Do

| # | Step |
|---|---|
| 1 | Read the plan above. The branch is cut at the commit of the last `v<N>.*` tag, and each dist-tag names the newest `<N>.x` npm holds: nothing is published |
| 2 | `NPM_CONFIG_OTP=<code> bun run scripts/release-maint.ts --major <N> --json`, with `gh` able to write and npm logged in with 2FA. It writes one dist-tag per package, so the code may expire on the way: run it again with a fresh one, done steps are skipped |
| 3 | `bun run scripts/release-maint.ts --check --json` answers `ok: true` |
| 4 | Expired instead: `git push origin --delete release/<N>.x`. The dist-tag stays on the last `<N>.x` |

## Never

- Cut the branch from `main`, or from a tag of another major. The lane ships patches of its own major only (`X_RELEASE_LANE_PATCH_ONLY`).
- Point `latest` at an older major. `maint-<N>` is the lane's only tag.
