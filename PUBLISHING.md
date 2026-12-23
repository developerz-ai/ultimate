# Publishing

Every framework package publishes to npm under the **`@ultimat3`** scope. `create-ultimate` is
unscoped, because `bunx create-ultimate myapp` is the first command a user ever runs.

Releases use **OIDC trusted publishing** from GitHub Actions
([`.github/workflows/release.yml`](.github/workflows/release.yml)). npm
mints a short-lived token from the run's OIDC identity and attaches a provenance attestation
automatically.

**This page states no current version, deliberately** — a version written into prose is stale on
the next tag. The commands below are the answer: every publishable workspace on npm at the stamped
version, every tarball carrying a provenance attestation, the tag annotated and pushed, its GitHub
Release published by the run that put them there.

One command answers the whole table below at once: **`bun run scripts/registry-audit.ts --json`**,
which resolves every derived name against npm and either says `<n>/<n> publishable packages are on
npm at <version>, every one attested` or names each gap with a runnable `fix:`.
`registry-audit.yml` runs it daily and files a `registry-drift` issue on a gap.

| Fact | Read it yourself |
|---|---|
| what npm serves | `npm view @ultimat3/core version` |
| attested, and by whom | `npm view @ultimat3/core@<version> dist.attestations _npmUser` |
| the derived publish list, in order | `bun run scripts/release-workflow.ts --json` |
| the repository is stamped at one version | `bun run scripts/release.ts --check <version> --json` |
| every package is on npm at that version, and npm's default `latest` is it | `bun run scripts/registry-audit.ts --json` |

**There is no publication hole today, and there have been two.** `@ultimat3/flags` was the first:
the workflow listed its `-w` flags by hand and omitted it. That list is now **derived** from
`scripts/list-workspaces.ts`, so every package is in it by construction — which is why the 2.0.0 run
published `flags` for the first time. `@ultimat3/scraping` was the second, for the opposite reason:
it landed *after* the 2.0.0 run, so no run had ever seen it. It was bootstrapped by hand on
2026-08-19 (step 1 below).

The pattern is the point: **a package added after a release run is unpublished until someone
bootstraps it**, and the derived list guarantees the *next* run fails loudly on it rather than
skipping it silently. Expect this again for the next new package.

The counts are a snapshot and go stale on the next release; that the list is derived is a rule and
does not. Read the state — `bun run scripts/release-workflow.ts --json` for the order,
`npm view <pkg> version` for what the registry holds — never this paragraph.

## Facts, as commands

No page in this repository states a release fact as a number. Each one is a command: run the
right-hand column, never quote the left. The root `CLAUDE.md` carries the commands alone; this is
what each answer means.

| Fact | Read it yourself |
|---|---|
| what this tree is stamped at, per workspace | `bun run scripts/list-workspaces.ts --json` — `.data[].version`; one value across every workspace, or the tree is out of lockstep |
| the whole repository is stamped at one version | `bun run scripts/release.ts --check <version>` — exits 1 and names every finding when it is not |
| the release workflow names every publishable workspace | `bun run scripts/release-workflow.ts --json` |
| every one of them is on npm at that version, attested, with npm's default `latest` on it | `bun run scripts/registry-audit.ts --json` — also names a new package owing its one bootstrap publish (step 1 of the bootstrap below), and a package that is on npm at the stamped version while `latest` serves another one (`X_REGISTRY_LATEST_DRIFT`), which is the release `npm install` and `bunx create-ultimate` would resolve |
| what npm serves, and what `bunx create-ultimate myapp` installs | `npm view @ultimat3/core version` |
| provenance on a release | `npm view @ultimat3/core@<version> dist.attestations _npmUser` — `GitHub Actions` is the workflow; a person's name is a hand publish with no attestation |
| the tag is **on the remote** | `bun run scripts/tag-on-origin.ts <version> --json` — `.data.onOrigin`, and `ok: false` when git could not answer, which is not the same as absent |
| the tag is **annotated**, not lightweight | `git ls-remote --tags origin refs/tags/v<version>^{}` — a line only for an annotated tag; `--follow-tags` never pushes a lightweight one, so `git tag -a` only |
| the GitHub Release exists — `release-tag.yml` creates it when the release PR merges | `gh release view v<version> --json tagName,isDraft,publishedAt` |
| a release is due — shipping commits nobody released | `bun run scripts/release-due.ts --json` — `.data.due`, `.data.reason`, `.data.command`, `.data.headSha` |
| the OIDC trusted publisher is attached, `Environment: npm-publish` | `NPM_CONFIG_OTP=<code> bun run scripts/trust-publishers.ts --check --json` — without a fresh OTP every package reads as missing |
| the `npm-publish` environment's `v*` tag rule and empty reviewer list | `gh api repos/developerz-ai/ultimate/environments/npm-publish --jq '.protection_rules, .deployment_branch_policy'`, then `gh api repos/developerz-ai/ultimate/environments/npm-publish/deployment-branch-policies` — expect `[]`, `custom_branch_policies: true`, and one entry `{"name":"v*","type":"tag"}` — a person with an admin token; the one boundary fact here no automation reads |
| a superseded major's maintenance lane: `release/<N>.x` on origin, `maint-<N>` on npm, inside its window | `bun run scripts/release-maint.ts --major <N> --dry-run --json` — every step `done` is a lane in place · `git ls-remote --heads origin 'release/*'` · `npm view @ultimat3/core dist-tags` |
| which majors have shipped, and what each one breaks | `ls docs/changelog/` · [`CHANGELOG.md`](CHANGELOG.md), the index · [`wiki/Upgrading.md`](wiki/Upgrading.md), one section per major |

## Lockstep versioning — the rule

**Every published package moves to the same version in one commit.** The packages import each
other by tier, so a mixed-version install is a combination nobody tested. There is no independent
package version, no changeset-per-package, and no "just bump the one that changed".

The rule is enforced, not documented: `x verify`'s **package-shape** step reports
`X_RELEASE_VERSION_SKEW` for a published package off the lockstep version, and for a sibling
`@ultimat3/*` pin left behind. Skew fails the gate rather than reaching the registry, where it
would surface as a failed install of a version that cannot be unpublished.

```sh
bun run scripts/release.ts --bump minor        # manifests, chart, changelog, AND the three derived
                                               # files: framework.manifest.json, bun.lock, the footer
bun install                                    # regenerate bun.lock, by hand — never Dependabot
bun install --frozen-lockfile                  # confirms what the bump already corrected
bun run scripts/release.ts --check 1.1.0       # what the release workflow asks before it publishes
bun run verify                                 # the gate, including the lockstep check
git add -A && git commit -m "chore: release 1.1.0"   # on a branch; open the PR and merge it
```

`bun run scripts/lockfile-pins.ts --write` is no longer a step — the bump performs it. It is still
the repair when something else moves a manifest, and running it after a bump is a no-op.

**Merging that PR is the release.** Nobody tags and nobody runs `gh release create`:
`.github/workflows/release-tag.yml` does both once ci.yml is green on the merged commit, then
dispatches the publish — [Ongoing releases](#ongoing-releases-automated), step 2.

The release script rewrites **every** workspace manifest, not just the ones that publish: the
reference app under `examples/` is private and never reaches npm, but it resolves `@ultimat3/*`
out of the same lockfile, so one pin left at the old version sends `bun install --frozen-lockfile`
to the registry for a version that is not there.

`bun.lock` is regenerated by hand and committed with the release. **Dependabot cannot write it** —
a dependency PR that touches versions arrives with a lockfile that has to be regenerated locally,
and installing over a conflicted lock produces a resolution nobody reviewed.

When that regenerated lockfile does reach `main` on the Dependabot PR, the window stays
Dependabot-only and `bun run scripts/release-due.ts` still asks for the `### Changed` line. Squash-merged,
git records one author per commit, so the landed commit keeps the Dependabot author; committed
separately, a `bun.lock`-only commit changes no path a published tarball packs, so it is counted
inert and the shipping commits are still the bot's. Either way the bump is a patch and the note
fires.

## One-time bootstrap (manual, requires npm auth)

A trusted publisher can only be attached to a package that **already exists**, so a package's first
version is published by hand by a member of the `ultimate` npm org. Every release after it goes
through the workflow.

The order is derived, never typed out — the same command the workflow runs, so the bootstrap and the
automated path cannot disagree:

```sh
npm login                                   # as an @ultimat3 org member
bun install

bun run scripts/list-workspaces.ts --json \
  | jq -r '.data | map(select(.publish == "public"))
            | group_by(.tier) | sort_by(.[0].tier)
            | .[] | (map("-w " + .name) | join(" "))' \
  | while read -r args; do npm publish $args --access public; done
```

To bootstrap **one** package — the usual case, and what `@ultimat3/scraping` needed on 2026-08-19 —
publish just that one:

```sh
npm publish -w <pkg> --access public --provenance=false
```

Which name to put there: the one in `bun run scripts/release-workflow.ts --json` that
`npm view <pkg> version` answers `E404` for. `As of 2026-08-19` there is none.

## One-time: configure the trusted publisher (per package)

On npmjs.com, for **each** package: `npmjs.com/package/<name>` → **Settings** →
**Trusted Publisher** → **GitHub Actions**, then enter:

| Field | Value |
| ----------------- | ---------------- |
| Organization/user | `developerz-ai` |
| Repository | `ultimate` |
| Workflow filename | `release.yml` |
| Environment | `npm-publish` |

The GitHub org is `developerz-ai` with a hyphen; the npm scope is `@ultimat3`. Both are correct.

`Environment` is the row that changed. It was **blank on the registry until 2026-08-19**, on every
package that had a publisher at all — this table says what it must be, and
`bun run scripts/trust-publishers.ts` is what makes it so; `--check` refuses a publisher that
carries none. Blank means *any* environment: npm accepts a
token from any run of `release.yml`, whatever job produced it and whatever approval it did or did
not pass. Setting it to `npm-publish` makes the registry itself refuse a token minted outside the
approval-gated environment, which is the half GitHub cannot enforce, and it must match
`environment.name` in the workflow exactly. Performing it is
[step 4](#4-set-environment-npm-publish-on-every-packages-trusted-publisher).

## Human steps outside this file

**`As of 2026-08-20` all four are done, for all 31 packages, and 3.0.0 and then 4.0.0 both went out
through the workflow because of it** — every tarball in both carries an attestation and
`_npmUser: GitHub Actions` (`npm view @ultimat3/core@4.0.0 dist.attestations _npmUser`).

**2.0.0 is the exception in the line, and its cause was step 3.** With no trusted publisher
attached, the OIDC exchange had nothing to verify against, so the workflow could not publish and
2.0.0 went out by hand: every `@ultimat3/*` package at 2.0.0 carries `_npmUser: sebyx07` and **no
`dist.attestations`**, while 1.1.0, 1.2.0, 3.0.0 and 4.0.0 carry both.

**Steps 3 and 4 on 2026-08-19 were not the first publishers this repo ever had.** 1.1.0 and 1.2.0
published under earlier ones — `npm view @ultimat3/core@1.2.0 _npmUser.trustedPublisher` answers an
`oidcConfigId`, and it is a *different* id from 3.0.0's, per package. What was new on 2026-08-19 is
that all 30 carry one **and** carry `Environment: npm-publish` with it.

**Two traps met while doing steps 3 and 4, both worth knowing before you redo them:**

| Trap | What happens |
|---|---|
| `npm trust list` itself needs an OTP | so `--check` without one reports **every** package missing. A `0/30` is not evidence of anything until a code is supplied — and the script takes it as `NPM_CONFIG_OTP=<code>`, never a `--otp` flag, which it does not parse |
| One OTP does not cover 30 packages | a code lasts 30s and npm rate-limits verification (`E429 … OTP verification failed`). Attach in batches on fresh codes; an already-attached package answers `E409 … already exists`, which is a success, not a failure |

Read the state, never this sentence:

```sh
bun run scripts/trust-publishers.ts --check --json
npm view @ultimat3/core@<version> dist.attestations
```

Step 2 is once per repository and stays done; **steps 1, 3 and 4 are once per package** and come due
again for every package added after a release run — all three were owed for `@ultimat3/scraping` and were done on 2026-08-19; step 1 is the
one that breaks a release.

**Three of the four are scriptable, and this file said otherwise until 2.0.0.** Only step 2's
*reviewer* choice is genuinely a human decision:

| Step | How |
|---|---|
| 1 · bootstrap a never-published package | `npm publish -w <pkg> --access public --provenance=false` |
| 2 · `npm-publish` environment + reviewers + `v*` tag rule | GitHub REST — `PUT /repos/{o}/{r}/environments/npm-publish`, then `POST .../deployment-branch-policies` with `{"name":"v*","type":"tag"}` |
| 3 · trusted publisher per package | `bun run scripts/trust-publishers.ts` — it wraps `npm trust github`, which shipped in **npm 12** |
| 4 · the environment ON each publisher | the same script; it passes `--environment npm-publish` |

**None of them fails loudly if you skip it** — that is the whole problem, and it is why each is
written out with what skipping it actually costs. Step 1 is the only one that breaks a release, and
it breaks it deep into the run, after packages have published irreversibly. **Nothing is owed
today** `As of 2026-08-20` — the 4.0.0 run reached all 30, and `bun run scripts/registry-audit.ts
--json` is how you confirm that rather than believing this sentence. Steps 1, 3 and 4 come due again for the
next package added after a release run: `bun run scripts/release-workflow.ts --json` lists what the next
run will reach, and `npm view <pkg> version` on a name it lists is how you find the one that is not
there yet.

**The accounting, exactly:** steps 1, 3 and 4 are read back by automation — step 1 by
`bun run scripts/registry-audit.ts --json`, steps 3 and 4 by
`bun run scripts/trust-publishers.ts --check --json`. The `npm-publish` environment's existence and
its `v*` tag rule are **not** read back by anything here: they are repository settings outside this
tree, checked by a person running the two `gh api` GETs in the table above — a hand check, never
automated enforcement, and no page here may describe them otherwise.

### 1. Bootstrap a never-published package by hand — do this first

**`As of 2026-08-19` nothing is owed here**: `@ultimat3/scraping` was bootstrapped and all 30 are on
the registry. This is the procedure for the next package that needs it, which is every package added
after a release run.

```sh
npm publish -w <pkg> --access public --provenance=false
```

**npm reads the credential from an `.npmrc`, not from a bare environment variable.** Setting
`npm_config__authToken` or `NODE_AUTH_TOKEN` alone is not enough: the bootstrap of `scraping`
answered `E404 Not Found - PUT` with a full session token belonging to an org **owner**, which reads
as a permissions problem and is not one. Either `npm login`, or point npm at the variable — never a
literal token in a file:

```sh
printf '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n' > "$HOME/.npmrc"
```

npm interpolates `${NODE_AUTH_TOKEN}` at read time, so the secret stays in the environment. Keep any
`.npmrc` you create out of source control and out of the package — `files` already excludes it, and
a token written literally into one is a credential leak waiting for a `git add`.

**A 404 immediately afterwards is propagation, not failure.** The public packument lagged the
publish by minutes. `npm access list packages @ultimat3` showed the record first, and a retry
answering `E403 … cannot publish over the previously published versions` is the confirmation.

**Why first.** Trusted publishing cannot bootstrap a package that does not exist yet, so a release
run reaches the new package and fails on it.

**Cost of skipping: an irreversible partial release.** The workflow publishes tier by tier and
aborts on the first failure, so every package ahead of the missing one is already on the registry at
the new version when the run dies, and npm publishes cannot be undone. The ordinal is derived, never
typed out — `bun run scripts/release-workflow.ts --json` prints the order, and reading it is the
only way to know the cost. When `scraping` was the hole it was 27th of 30, i.e. 26 published before
the abort.

**A bootstrap cannot carry provenance.** `publishConfig.provenance: true` is on every package, and
npm can only attest from CI — a local publish dies with `EUSAGE — Automatic provenance generation
not supported for provider: null`. Pass `--provenance=false` on that one invocation. **Never edit
`publishConfig`**: the field is what keeps provenance on every later release, and removing it
degrades them all silently. The bootstrapped version is the one version of that package with no
attestation.

**Do not "fix" this by removing `scraping` from the list.** The list is derived precisely so no
package can be silently absent again; the loud failure is the feature.

**This happened once already, and was closed.** `@ultimat3/flags` was the same shape — never
published, in the derived list, fifth of 29 — and 2.0.0 closed it with exactly this command. Its
version history is the shape a bootstrap leaves behind, and it is two versions long: `npm view
@ultimat3/flags versions` answers `2.0.0` (hand-published, no attestation) and then `3.0.0` and
`4.0.0` (the workflow, with provenance). `@ultimat3/scraping` reads identically.

### 2. Create the `npm-publish` environment — no reviewers, the tag rule is the gate

Repo → **Settings** → **Environments** → **New environment** → name it `npm-publish`. **No
required reviewers**, by the owner's decision on 2026-09-05: a release is cut by the gate
(`bun run verify` on the release commit, then ci.yml's whole run on that commit, whose verdict
`release.yml`'s `check` job requires) and by the `v*` tag
rule below, and a human click between "green on a tag" and "published" was one more thing to
wait for at 9am. The environment's value is the tag rule (step 3) and the trusted-publisher
binding (step 4), not a reviewer.

**Cost of skipping: the release publishes anyway, ungated.** GitHub's own documentation:
*"Running a workflow that references an environment that does not exist will create an environment
with the referenced name"* — and an environment created that way carries **no protection rules**. So
`release.yml`'s `environment: npm-publish` does not fail on a missing environment; it silently
creates an empty one and runs unprotected, looking gated in the YAML while being gated by nothing.
This is the step most likely to be assumed done.

**Checking it held is a hand step — the one step nothing in this tree reads back.** Environment
settings are repository settings outside this tree; nothing here reads them. A person with an
admin token runs:

```sh
gh api repos/developerz-ai/ultimate/environments/npm-publish --jq '.protection_rules, .deployment_branch_policy'
gh api repos/developerz-ai/ultimate/environments/npm-publish/deployment-branch-policies
```

Expect `[]` and `{"custom_branch_policies": true}` from the first, and exactly one entry
`{"name":"v*","type":"tag"}` from the second — the same two commands the
[Facts, as commands](#facts-as-commands) table carries, `As of 2026-10` a hand check and never
automated enforcement.

### 3. Restrict that environment to release tags

Same screen → **Deployment branches and tags** → **Selected branches and tags** → add a **tag** rule
`v*`.

**Cost of skipping: one less layer, not zero.** `release.yml`'s first step already refuses any ref
that is not `refs/tags/v*`, so a branch still cannot publish. This makes GitHub refuse before the
job starts rather than in its first step, which matters because a job that starts has already been
granted `id-token: write`.

### 4. Set `Environment: npm-publish` on every package's trusted publisher

On npmjs.com, for **each** published package: `npmjs.com/package/<name>` → **Settings** →
**Trusted Publisher** → set the **Environment** field to `npm-publish`. It must match
`environment.name` in `release.yml` exactly.

**Cost of skipping: the registry enforces nothing about which job published.** Blank — which every
publisher was until 2026-08-19 — means *any* environment: npm accepts a token minted by any run of
`release.yml`, whichever job produced it and whatever approval it did or did not pass. Steps 2 and
3 are GitHub refusing to start the job; this is npm refusing the token. Without it, a change to
this workflow that drops the `environment:` line loses the gate with nothing outside the repo
noticing.

## Publish order (dependency tiers)

Lowest tier first, because a package must be on the registry before anything that imports it —
and **within a tier, dependencies first**: the declared sideways edges (`core → schema`,
`realtime → query`, `cli → admin`, `cli → testing`) put a dependant in the same tier as what it
imports. The workflow **derives** the order from `bun run scripts/list-workspaces.ts --json`, which
lists the public workspaces through `publishSequence` (`scripts/lib/workspaces.ts`), and publishes
them tier by tier in the order listed. That derivation is the rule. The table below is a reader's
snapshot of what it answered `As of 2026-10`, in publish order — never a source, and a new package
appears in the real list by existing on disk, whether or not anyone updates this table.

| Tier | Packages, in publish order |
|---|---|
| 0 | `schema` `core` |
| 1 | `cache` `db` `flags` `i18n` `money` `seo` `storage` `time` |
| 2 | `auth` `entity` `http` `policy` |
| 3 | `action` `jobs` `query` `realtime` |
| 4 | `ai` `mail` `manifest` `mcp` `notify` `pwa` `render` `ui` |
| 5 | `admin` `scraping` `testing` `cli` |
| 6 | `create-ultimate` (depends on `@ultimat3/cli`) |

## Ongoing releases (automated)

**Before the bump, rehearse the tree on real apps**: `heavy bun run release:rehearse --app <dir> --json`.
Each is cloned at its HEAD, upgraded by this tree's own `x upgrade` from loopback, and checked before
and after; only a new red is a finding. The adopter canary asks the same of npm after the release.

**`## [Unreleased]` in `CHANGELOG.md` IS the release notes.** Each change writes its note as one
file, `.changes/<issue>-<slug>.md`: a `### Added`, `### Changed`, `### Deprecated`, `### Removed`,
`### Fixed`, `### Security` or `### Highlights` line, a blank line, then its bullets — the block it
would have been under `[Unreleased]`, so two open pull requests never edit one line (#1484). Every
rule and the release read `[Unreleased]` with the fragments folded in, each under its heading in
file-name order. Validate them before a bump with `bun run changelog-check --json`: one the fold
cannot read is `X_CHANGELOG_FRAGMENT_INVALID`, and the release itself refuses to start over one, or
over a fragment git does not track. Step 1 moves that body to `docs/changelog/<version>.md`, adds its row to the index table in
`CHANGELOG.md` and opens a fresh empty `[Unreleased]`. `CHANGELOG.md` is the index, one file per
release holds its notes; a release section written into the index, or a table row out of step with
its file, is `X_DOC_CHANGELOG_SECTION_INVALID`, fixed by `bun run scripts/changelog-index.ts --write`.
A release with nothing under `[Unreleased]` and no commit since the previous tag is **refused**
(`X_DOC_CHANGELOG_SECTION_INVALID`), never published as an empty section.

**The major window** ([`wiki/Stability.md`](wiki/Stability.md)): from v30, at most one major per 90
days, counted between the dated `## X.0.0` headings. `--bump major` (or `--version X.0.0`) inside it
is refused before a file moves (`X_RELEASE_MAJOR_WINDOW`), `--check` refuses it again before a tag,
and the gate refuses a dated section that broke it. A break waits on `next`; the only exception is
a security fix that cannot be non-breaking, `--bump major --security GHSA-xxxx-xxxx-xxxx`, which
records the advisory under the heading and owes `Security-Exception: <id>` in the commit body.
Every section from 30.0.0 opens with `### Highlights` (at most five bullets), which is the Release
body with the Upgrading anchor and a link to the full section.

**A feature that retires a workaround says so, and adds its row.** Apps keep what they wrote while
the framework lacked something (`render: 'ssr'` "until a hole marker ships"). The release note
carries `retires the workaround` followed by the row id in backticks, on its line under `### Added`
or `### Changed`; the row goes into `SUPERSEDED_WORKAROUNDS` (`packages/cli/src/superseded.ts`) with
`shippedIn` set to that release and an example in `doctor-superseded.test.ts`. `x doctor` and
`x upgrade` then warn every app still holding it (`X_SUPERSEDED_WORKAROUND`). A marker with no id,
an id with no row, or a row naming another release is `X_DOC_WORKAROUND_UNTABLED`
(`bun run scripts/changelog-check.ts --json`).

**Branches and dist-tags.** `main` ships minors and patches under `latest`; `next` holds the breaks
and is gated on push; `next-sync.yml` merges `main` into it weekly (a conflict or a workflow-file change
opens one issue with the push command, closed by the next clean run). A superseded major
from v30 keeps a **maintenance lane** for six calendar months from its successor's opening release
(SECURITY.md): the branch `release/<major>.x` and the npm dist-tag `maint-<major>`, both derived from
the dated headings in `docs/changelog/` (`maintWindows`, `scripts/lib/release-maint.ts`) — 30's runs
2026-11-10 to 2027-05-10. `ci.yml` and `release-tag.yml` match exactly `release/[0-9]+.x`, and
`scripts/release.ts` refuses any other `release/*` name (`X_RELEASE_BRANCH_NAME`).

| Step | Command | Who |
|---|---|---|
| see the lane a major is owed, and what is missing | `bun run scripts/release-maint.ts --major <N> --dry-run --json` — `.data.steps[]`, each `pending` or `done` | anyone |
| cut it: `release/<N>.x` on origin at the commit of the last `v<N>.*` tag (`gh api …/git/refs`), then `npm dist-tag add <pkg>@<newest N.x on npm> maint-<N>` for every publishable workspace | `NPM_CONFIG_OTP=<code> bun run scripts/release-maint.ts --major <N> --json` — idempotent: a step already true is skipped, so a run stopped by an expired OTP is re-run (`X_MAINT_LANE_WRITE_FAILED`); a major with no open window is refused (`X_MAINT_LANE_REFUSED`) | a maintainer: `gh` with write access, npm with 2FA |
| ship a security patch on it | on `release/<N>.x`, or a branch tracking it (`git switch -c chore/release-<v> origin/release/<N>.x`): `bun run scripts/release.ts --bump patch`, PR into `release/<N>.x` — on a line cut from a tag that carries `scripts/lib/release-lane.ts` (31 on), a minor, a major, or a tree at another major is refused there (`X_RELEASE_LANE_PATCH_ONLY`) | as any release |
| close it once the window ends | `git push origin --delete release/<N>.x`; the dist-tag stays on the last N.x | a maintainer |

A bump PR merged to `release/<major>.x` is released exactly as on `main` (`release-tag.yml` runs on
both), and `release.yml` publishes it with `npm publish --tag` from `scripts/dist-tag.ts`: `latest`
while that major is current, `maint-<major>` once its successor ships, `next` for a prerelease.
`release-tag.yml` — main's copy, which every line meets — refuses to tag a version from
`release/<N>.x` that is not an `N.Y.Z` patch or that `scripts/dist-tag.ts` would not put under
`maint-<N>`, before the tag exists (`scripts/release-tag-workflow-shape.test.ts`): `release.yml`
runs from the tag, and a line cut from an old tag carries that tag's scripts, so the guard lives
where every line meets it. The publish is the same OIDC trusted-publisher run as any release, never
a token. `bun run scripts/registry-audit.ts` audits `latest` and every `maint-*` tag; the daily
checkup's maintenance-lane row (`scripts/lib/health-maint.ts`) is red while a window is open and its
branch or dist-tag is absent (`X_MAINT_LANE_ABSENT`), and once it has closed with the branch still
up (`X_MAINT_LANE_EXPIRED`).

0. **On a major only:** `wiki/Upgrading.md` already carries a `## <previous major>.x → <new major>`
   section, written when the first breaking change landed — releasing it is deleting `unreleased`
   from its heading and updating the summary table's counts. If the section does not exist, stop and
   write it before tagging; the procedure is
   [`docs/architecture/19-cutting-a-major.md`](docs/architecture/19-cutting-a-major.md).
   The counts are checked against that major's own file, `docs/changelog/<major>.0.0.md` —
   `bun run scripts/changelog-check.ts --json`.
1. `bun run scripts/release.ts --bump patch|minor|major` — bumps every package in lockstep and
   **promotes** `## [Unreleased]` to `docs/changelog/<version>.md`, headed `## X.Y.Z - <date>`, with its
   row in the `CHANGELOG.md` index and a fresh empty `[Unreleased]`, and deletes the `.changes/`
   fragments it promoted. Commit subjects since the
   previous tag are appended **inside** that file under
   `### Commits`. Dry it first: `--bump patch --dry-run --json` computes the promotion, refuses on
   the same findings, names the three writes below, and writes nothing.

   **It writes the three DERIVED files too**, `As of 2026-09-06`, after the manifests and through
   the same passes the standalone commands run — never a second copy:

   | Written | Why the manifests alone are not enough |
   |---|---|
   | `framework.manifest.json` (`bun run manifest`) | it embeds every package version — 32 lines a bump moves, `X_MANIFEST_DRIFT` if it does not |
   | `bun.lock` (`bun run lockfile:fix`) | `bun install` refreshes only a workspace whose own manifest changed, and `--frozen-lockfile` accepts every stale range — 235 facts at 19.3.0 |
   | `wiki/_Footer.md` (the one page that stamps a version) | the footer renders under all 46 wiki pages, so one release moves one line |

   A write it cannot perform is a **refusal** carrying the command that performs that one write, and
   `--check <version>` now asks the same three questions — so a tree that owes any of them is
   refused by the release workflow's own "the repo is stamped at the version this tag claims" step,
   in the `check` job, before the publish job exists. **v19.3.0 is the tag that shipped without
   them**: `--check 19.3.0` answered `31 packages are stamped at 19.3.0` on that tree, the
   workflow's own `verify` re-run (since removed) refused it 157 seconds later on all three, and the
   run published nothing. Read the state, never this paragraph:
   `bun run scripts/release.ts --check <version> --json`.

   **It refuses three things before it writes anything**, `As of 2026-11-10`: a working tree with
   changes in it (`X_RELEASE_TREE_DIRTY` — the release commit would carry them; the cause lists the
   paths), a version that does not move forward (`X_RELEASE_VERSION_INVALID` — `--version` at or
   below the current one, or `--version` and `--bump` together, where one used to win silently),
   and a `release/*` branch that is not a `release/<major>.x` line (`X_RELEASE_BRANCH_NAME`).
2. Commit on a branch named **`chore/release-X.Y.Z`**, open the `chore: release X.Y.Z` PR and merge
   it. Never `release/X.Y.Z`: the 31.1.0 bump branch was, and `v31.1.0` was tagged on the PR head
   instead of `main`'s merge commit (#1054); `ci.yml` and `release-tag.yml` now run on
   `release/[0-9]+.x` only. **That is the whole
   release**, `As of 2026-10`, for a maintainer and `developerz-ai[bot]` alike — no hand tag, no
   `gh release create`. When ci.yml concludes `success` on the push of the **release commit** to
   `main` — its subject matches `scripts/lib/release-subject.ts`, so no later commit (a Dependabot
   merge whose CI finished first) is ever tagged with notes that do not describe it —
   `.github/workflows/release-tag.yml` reads the stamped version and, if `vX.Y.Z` does not exist
   yet: refuses unless `bun run scripts/release.ts --check X.Y.Z` passes, creates the **annotated**
   tag on the commit ci.yml judged (a tag object, then its ref), creates the GitHub Release with that
   version's `docs/changelog/<version>.md` as its notes (`bun run scripts/release-notes.ts --version X.Y.Z`)
   and `--verify-tag`, and dispatches `release.yml` at the tag. If the tag already exists it stops
   quietly — a maintainer who still tags by hand races nothing. A release commit whose own CI was
   red or cancelled is cut by re-running its failed jobs (`gh run rerun <run-id> --failed`), which
   fires the workflow again for that commit. Two jobs, so no dependency code runs beside a write
   token: `prepare` (read-only) checks out, installs and runs the scripts; `cut` (contents and
   actions write) has no checkout and no install, only `gh`.
3. Why a dispatch: a Release made with `GITHUB_TOKEN` fires no `release: published`, while
   `workflow_dispatch` is GitHub's exception, so exactly one publish run starts. It runs at
   `refs/tags/vX.Y.Z`, which the first step of `release.yml` requires (**a branch will not do**) and
   the `npm-publish` environment's `v*` rule admits. A half-cut release — a tag with no Release, a
   Release with no dispatch — is finished with the command the failed step prints; a re-run stops
   at the existing tag. The manual equivalent stays legal: **Actions → release → Run workflow** with
   the tag selected and the version typed in.
4. The workflow's **`check` job** runs first, with no environment and no `id-token`: the ref must
   be `refs/tags/v*`, the tree must be stamped at the tag's version (`release.ts --check`), and
   ci.yml's whole run — the merged gate and every app, scaffold, package and container job beside
   it — must have concluded `success` on the tagged commit: read, never re-run, waiting up to 20
   minutes for a run still in flight. That run is a run of everything: ci.yml's `tested` job,
   which lets a push reuse the green pull-request run of the same tree, never asks on a
   `chore: release ` or `release: ` subject (`scripts/ci-workflow-shape-tested.test.ts`). A Release cut before the bump (the
   `developerz-ai[bot]` shape) fails here, before any `npm-publish` deployment is requested.
5. Only then does the **`publish` job** start behind `environment: npm-publish` — nobody approves
   anything today, the environment has no reviewers (human step 2 above) — and publish each tier over
   OIDC.
6. Then the **`npm-scaffold` job** proves what npm SERVES, with no `id-token` and no workspace on
   the path. It waits until `registry-audit --tarballs` sees every package at the version, attested,
   and HEADs every `dist.tarball` with a 200 — npm lists a version before it serves the file, and
   v29.4.0's scaffold 404'd on `http-29.4.0.tgz` after the listing passed (As of 2026-11) — then runs
   `bunx create-ultimate@<version>`, `bun install`, `bun run setup`, `bun run check` and
   `docker build -f docker/Dockerfile .` in a temp directory. CI's scaffold smoke builds against
   workspace links, so this is the one check that a registry-only gap (an export the tarball lacks)
   cannot pass. Red means the release shipped broken and the next patch is owed — never an unpublish.

### When a release is due

The maintainer bot judges it weekly (`.dz/briefs/release-due.md`), reading what would ship, and when
one is needed that same run opens the `chore: release X.Y.Z` PR; a merge alone never cuts a release,
and a maintainer can still cut one by hand. A fix for a security advisory
a first-tier source confirms is the one off-cycle release: `devops.watch` (`.dz/maintainer/maintainer.yml`) files and lands the fix,
and the bump for it is the next `release-due` run (Monday) unless a maintainer cuts it sooner by hand
(§ Ongoing releases). The owner's bar for that: a published advisory, CVSS ≥ 7.0 or KEV-listed.
`bun run scripts/release-due.ts --json` gathers the facts for that judgement, fetching `origin/main`'s
tip when the checkout lacks it. The window is every commit since the highest `v*` tag HEAD contains,
release commits excluded. A commit **ships** when it changes a path a published tarball packs —
each package's `files` field, plus its `package.json` — minus `*.md`, tests and fixtures. Root
tooling, `bun.lock`, `.github/`, docs, the wiki and the tracked apps ship nothing.

| `.data.reason` | Not due because |
|---|---|
| `awaiting_tag` | the tree is stamped past the last tag: a release PR merged and `release-tag.yml` has not tagged it yet |
| `nothing_ships` | no commit in the window changes a published file |
| `major_needs_a_maintainer` | a `BREAKING —` line under `[Unreleased]`, or a `!:` subject: a major's `wiki/Upgrading.md` walkthrough is a maintainer's judgement |
| `settling` | the oldest shipping commit is younger than `--settle-hours` (default 24); `.data.dueAt` says when |

Otherwise `.data.due` is `true`, which says shipping commits have waited and leaves the call to the judge, and the bump is still the prose rule (`BREAKING —` or `!:` major, `### Added` or a
`feat:` subject minor, else patch — `### Changed` alone is a patch, as 20.1.2 and 20.2.1 were).

Every field of `DueDecision` in `scripts/lib/release-due-rule.ts`, one row each:

| `.data` field | Type | Holds |
|---|---|---|
| `due` | boolean | a release is due |
| `reason` | string | why not, one of the four reason rows above, absent when `due` |
| `detail` | string | the one-sentence answer: window, oldest shipping commit's age, bump |
| `bump` | string | major/minor/patch, decided by the rules this section keeps in prose |
| `next` | string | the version the bump produces |
| `shipping` | array | the shipping commits, sha/subject/author/committedAt/packages each |
| `inert` | number | window commits that ship nothing |
| `dueAt` | string | ISO-8601 UTC, when a settling window becomes due |
| `command` | string | the one command to run next, e.g. `bun run scripts/release.ts --version <next>` |
| `notes` | array | what `[Unreleased]` owes first — a Dependabot-only window: a `### Changed` line per bumped dependency |
| `breaking` | array | the verbatim `BREAKING —` lines and `!:` subjects that forced a major, empty on every other decision, and the list the maintainer issue pastes |
| `headSha` | string | HEAD's SHA when the decision resolved, the anchor an ask body quotes |
| `windowOpensOn` | string | `YYYY-MM-DD`, on a `major_needs_a_maintainer` decision made before the next major window opens ([Stability](wiki/Stability.md)); the maintainer's call waits for that date |

No `vX.Y.Z` tag reachable — a shallow or tagless clone — is `X_RELEASE_TAG_UNREACHABLE`. HEAD
not at `origin/main`'s tip is `X_RELEASE_HEAD_NOT_MAIN`: the script fetches `origin/main` when
the checkout lacks it, and refuses rather than answer against a base the consumer could not
anchor to.

**A publish that failed half way is resumed by re-running it**:
`gh run rerun <run-id> --failed`. The publish step asks `npm view <pkg>@<version> version` first
and skips, with a `::notice::`, every package npm already holds at that version. Until 2026-09-23
the re-run died `E403` on the first package the failed attempt had published.

## Releasing without a human in the loop

**The flow is: merge the release PR, and CI tags, releases and publishes to npm.** Nothing else
publishes. No token is involved anywhere in it — the workflow authenticates over OIDC as the
trusted publisher, which is what stamps every tarball with a provenance attestation.

**`.env` is not part of that flow.** It is needed for exactly one thing: the **one-time bootstrap of
a package that has never been published** (step 1), which no trusted publisher can do, because a
publisher cannot attach to a package that does not exist on the registry yet. Adding a new
`@ultimat3/*` package is the only event that calls for it.

So: `bun run workspaces:list` returning a count the last release did not publish means step 1 is
due. Any other release needs no credentials on any machine.

**Never publish with `NPM_TOKEN` outside that bootstrap.** It works, and it is the wrong path: a
local `npm publish` bypasses the OIDC exchange, so the tarballs carry **no provenance attestation**.
That is precisely what makes 2.0.0 the one release in this project's history with
`_npmUser: sebyx07` and no `dist.attestations`. Every release from 3.0.0 went out through the
workflow and carries both. A release that trades provenance for convenience is worth less than one
that waits.

**An agent can drive the whole flow unattended**, because none of it needs a secret it does not
already have: `bun run scripts/release-due.ts --json`, then the bump PR, then the merge on green CI.
`release-tag.yml` cuts the tag and the Release; nobody approves the environment.

What the credentials are actually for:

| Credential | Use | Not for |
|---|---|---|
| `NPM_TOTP_SECRET` | generating an OTP for `scripts/trust-publishers.ts --check --json`, which reads as `0/30 missing` without one | — |
| `NPM_TOKEN` | `npm whoami`, and the **one-time bootstrap** of a package that has never been published (step 1) — the only publish a trusted publisher cannot do, because it cannot attach to a package that does not exist yet | every other publish |

**Step 5 without a person** is the default since 2026-09-05: the environment carries no
reviewer, so a release dispatched at a `v*` tag publishes on its own. The checks a
reviewer used to make are the ones the release commit and the workflow already run — the tree
stamped at the tag (`bun run scripts/release.ts --check X.Y.Z`), the full gate, the publish
order (`bun run scripts/release-workflow.ts --json`), and for a major the upgrade section in
`wiki/Upgrading.md`. If a reviewer is ever wanted again, it is one `PUT
/repos/{o}/{r}/environments/npm-publish` with `reviewers` set, and this section is what to
rewrite.

**A new package added since the last release still needs step 1 by hand**, and that is the one
place `NPM_TOKEN` is correct. `bun run workspaces:list` naming a count higher than the last release
published is the signal; `bun run scripts/registry-audit.ts --json` names each gap with a runnable
`fix:`.

## Requirements baked into the workflow

| Requirement | Where |
|---|---|
| `permissions: id-token: write` | lets npm mint the OIDC token |
| `id-token: write` on the `publish` job only | the `check` job runs `bun install` and never holds the publishing identity |
| a `check` job with no environment, `publish` `needs:` it | a refusable release is refused before any `npm-publish` deployment is requested |
| `environment: npm-publish` | the `v*` tag rule holds the identity above to release tags; reviewers, if ever configured, approve here |
| ref must be `refs/tags/v*` | the first step, before checkout — a dispatch off a branch cannot publish |
| npm CLI `>= 11.5.1` | the workflow upgrades npm; Node 22 ships an older one |
| npm pinned to `11.5.2` | 11.6.x regressed provenance (`Cannot find module 'sigstore'`) |
| every action pinned by commit SHA, `actions/*` included | the repo rule in `.github/actions/setup/action.yml`, held in every workflow by `scripts/workflow-pins.test.ts` — and this workflow ends in an irreversible publish |
| `publishConfig.access: public` + `provenance: true` | every package.json |
| a real `LICENSE` per package, tests excluded from `files` | enforced by the `package-shape` step |
| `concurrency.cancel-in-progress: false` | an npm publish cannot be undone |
| `release-tag.yml` on ci.yml's green push run of the release commit to `main` or a `release/<major>.x` branch (`release/[0-9]+.x`) | merging the release PR is the release, and only the release commit is tagged: a read-only `prepare` job, then a `cut` job with no checkout and no install — an annotated tag, a Release from the changelog section with `--verify-tag`, a dispatch of this workflow — held by `scripts/release-tag-workflow-shape.test.ts` |
| `scripts/release.ts --check <version>` in the `check` job | the tag and the manifests must be the same version, and a major is inside its window — see below |
| `npm publish --tag "$DIST_TAG"`, the tag from `scripts/dist-tag.ts` in the `check` job | a maintenance release of an older major never moves `latest`; held by `scripts/release-workflow-shape.test.ts` |
| ci.yml's whole run `success` on the tagged commit | nothing reaches the registry unverified: the framework gate (`verify`, the merge of every `gate` part) AND every tracked app, scaffold, per-package coverage bar and container build of the same run. It read the `verify` job alone until 2026-10, so a tag with a red app gate published. The workflow used to re-run `verify` itself with no services: the 21.0.0 run executed 10 of 342 live tests |
| a package already on npm at the version is skipped | a failed publish is resumable (`gh run rerun <run-id> --failed`) |

### Why `--check` is a separate gate from `verify`

The lockstep rule compares the 30 packages **to each other**, so 30 manifests all reading `1.2.0`
pass `verify` while the tag says `v1.10.1` — and every publish then dies `EPUBLISHCONFLICT` on a
version already on the registry, one package at a time, halfway through a release. `--check` anchors
the comparison to the version read off the tag.

`git describe` names the tag and `bun run scripts/release.ts --check <version> --json` passes
against it — run both rather than reading a version here — and the check itself is a step of the
workflow
([`.github/workflows/release.yml`](.github/workflows/release.yml), the `bun run scripts/release.ts
--check` run). Earlier in 2026-08 this repo was in exactly the broken state: `git describe` answered
`v1.10.1-37-g837adfa` with every `package.json` at `1.2.0`, and the workflow ran no such check
despite `scripts/release.ts` claiming it did. The drift is the snapshot; that the tag and the
manifests must agree before a publish is the rule.

## What is published

`exports` points at `./src/index.ts` — the TypeScript source, not a build artifact. Ultimate is
Bun-only, and Bun runs TypeScript directly; a `dist/` would be a second thing to keep in sync and
a worse stack trace.

Every published package carries the identical `files`, and nothing else reaches the tarball:

```json
"files": ["src", "!src/**/*.test.ts", "README.md", "LICENSE"]
```

The exclusion is not cosmetic. `src` sweeps in every `<file>.test.ts` beside it — 393 files, over
half of `@ultimat3/cli`'s tarball — and they run against the frozen clock, seeded RNG and sealed
network `scripts/test-setup.ts` preloads, which a consumer's test runner does not have. Dropping
them halves the install: `@ultimat3/cli` 974kB → 541kB, `@ultimat3/core` 348kB → 221kB.

`LICENSE` is a **real file in each package directory**, not a pointer at the repo root's copy. npm
silently skips a `files` entry with no file behind it, so a package can declare `"license": "MIT"`,
name `LICENSE` in `files`, and ship the grant in neither — which is what every package did until the
gate learned to check. `As of 2026-08` all 30 carry one (`ls packages/*/LICENSE`).
`bun run scripts/new-package.ts` writes it, so a new package cannot regress.

Both halves are enforced by `x verify`'s **package-shape** step, per axiom 3 — a published package
that promises a file it does not carry, publishes its tests, or has no `files` allowlist at all is
`X_PACKAGE_SHAPE`, before the tarball rather than after. Private packages are exempt: a generated
app's `packages/*` never reach a registry.

## Unpublishing

Don't. npm allows it for 72 hours and it breaks every lockfile that already resolved the version.
Publish a patch instead, and if a version is genuinely dangerous, `npm deprecate` it with the
version to move to.

## Publication history

Moved here from the wiki's front page and its FAQ, `As of 2026-11`: a stranger's first screen
answers what and how, and this is where how each release reached npm is kept. Resolve the present
rather than reading the past: `bun run scripts/registry-audit.ts --json`.

| Release | How it was published |
|---|---|
| 1.0.0 | the manual bootstrap every package needs before a trusted publisher can attach |
| 2.0.0 | by hand, with no trusted publisher attached for the OIDC exchange to verify against: its tarballs carry **no attestation** and `_npmUser: sebyx07` |
| 3.0.0 on | through [`release.yml`](.github/workflows/release.yml) over OIDC, each tarball attested, `_npmUser: GitHub Actions` |

- `@ultimat3/scraping` and `@ultimat3/flags` were the two never-published packages; both were
  closed by the one-time manual bootstrap, `@ultimat3/scraping` at 2.0.0.
- No publication holes since 2026-08-20: all 32 workspaces resolve at one version, and
  [`registry-audit.yml`](.github/workflows/registry-audit.yml) files an issue on the day that stops
  being true.
- A wiki row that says "fixed in <version>" means fixed in a release you can install; an "on 1.2.0,
  do X" column beside one is for readers still pinned to 1.x.
- Every major so far was a correctness sweep and none shipped a codemod, so each `BREAKING —` entry
  names its own manual edit ([`wiki/Upgrading.md`](wiki/Upgrading.md)).
