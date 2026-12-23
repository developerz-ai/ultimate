# `next` is behind `main`

**`next` carries the breaks the next major ships, so a fix it lacks is a fix that major loses.**
`.github/workflows/next-sync.yml` merges `main` into it every Sunday. A week it could not is one open
issue, `next-sync: main is not merged into next`, and a red run.

## Notice

| Signal | Command | Behind when |
|---|---|---|
| the tracking issue | `gh issue list --state open --author app/github-actions --search 'next-sync: main is not merged into next in:title' --limit 100 --json number,title,url` | the exact title is open |
| the commits `next` lacks | `gh api repos/{owner}/{repo}/compare/next...main --jq .ahead_by` | more than the week's |

## Do

| The issue says | Do |
|---|---|
| it conflicted | `bun run scripts/next-sync.ts` from a clean `main`. It works on the branch `chore/next-sync`, joins a major already squashed into `main`, takes `main`'s version stamps, regenerates `bun.lock`, and stops at the files a person decides. Resolve them, `git add` them, run it again until it says merged |
| the merge changes workflow files | the same command; it stops nowhere. The job token may not push `.github/workflows/`, a maintainer may. The repository secret `NEXT_SYNC_TOKEN` (contents and workflows write) ends this kind for good |
| a job failed | its log's `::error::` line names the cause and the fix |

Then `git push origin chore/next-sync:next` and `gh workflow run next-sync.yml`: the clean run closes the
issue. `ci.yml` on `next` is the verdict on the merge.

A file both sides changed is decided by what it is: a parked break
(`scripts/lib/next-breaks-list.ts`) stays, and code `main` wrote against what that break removed moves
with it. The same change made on both sides takes `main`'s.

## Never

- `git merge -X theirs`, or `main`'s tree over `next`: a parked break vanishes with no conflict to show for it.
- `git push --force` to `next`. Its commits are what the next major ships.
- Edit `bun.lock` by hand. Resolve the manifests and run the script again.
