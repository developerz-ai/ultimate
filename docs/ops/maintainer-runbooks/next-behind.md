# `next` is behind `main`

**`next` carries the breaks of the next major, so a fix it lacks is a fix that major loses.**
`.github/workflows/next-sync.yml` merges `main` into it every Sunday. A successfully reported block
leaves a `next-sync blocked=…` entry in the run summary, both job results, and one open tracking
issue. The report job name also records the actual fetched main SHA and block status for the jobs API.
The run's recorded `main` revision can predate that input, and is not a tested revision.
A green report only means issue handling succeeded. A report failure means the lookup,
validation or issue write failed; a merge or push job failure stays red independently.

## Notice

| Signal | Where to check | What it shows |
|---|---|---|
| blocked status | latest scheduled `next-sync.yml` run summary | a conflict, a workflow-file refusal, or a failed merge or push job |
| the tracking issue | paginated exact lookup below | report of a block; closing the issue by hand does not sync the branches |
| the commits `next` lacks | `gh api repos/{owner}/{repo}/compare/next...main --jq .ahead_by` | how many commits on `main` are missing from `next` |

The workflow validates tracker #2078 directly by title, bot author and open issue state. A confirmed
HTTP 404 also triggers the paginated recovery lookup; other lookup failures stop without writes.
From the repository, list exact open bot issues, not PRs. More than one match is ambiguous.

```bash
set -o pipefail
gh api --paginate --slurp 'repos/{owner}/{repo}/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100' |
  jq '[.[][] | select(.title == "next-sync: main is not merged into next" and
    .user.login == "github-actions[bot]" and (has("pull_request") | not)) | {number, html_url}]'
```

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
- `git push --force` to `next`. Its commits are the next major.
- Edit `bun.lock` by hand. Resolve the manifests and run the script again.
