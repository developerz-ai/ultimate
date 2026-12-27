// How much of the gate one run of `ci.yml` owes: every part (`full`), the steps that read prose
// (`prose`), or none because a green pull request run gated this very tree (`tested`). Every doubt
// is `full` — a whole gate costs minutes, a wrong skip ships — and `verify` is skipped only where
// another job proved the tree, because GitHub counts a skipped required check as passed.

import { TEST_COMPOSE_PATH, TEST_ENV_PATH } from '../scaffold-test-services';
import { RUNS_ON } from './runner';

/** What the scope step reads beyond the checkout: this workflow's runs, and the merged request. */
export const SCOPE_PERMISSIONS = `    # Read only, for the \`scope\` step alone: what already ran, and which pull request merged.
    permissions:
      contents: read
      actions: read
      pull-requests: read
`;

/**
 * The rest of the commit's history, which a checkout one commit deep has not got. The job token
 * answers this one command through \`gh\`'s credential helper and is written nowhere.
 */
const fetchHistory = (options: string): string =>
  `git -c credential.helper= -c credential.helper='!gh auth git-credential' fetch -q --unshallow ${options}origin "$GITHUB_SHA"`;

/**
 * The plan job's last step. The diff is measured from the nearest ancestor a green push run of the
 * default branch PROVED, never from the push before: a README fix on top of a red commit would
 * otherwise skip the suites that commit broke. `event=push`, because a fork's pull request from its
 * own `main` carries this branch's name and a workflow the fork wrote. `--no-renames` lists both
 * halves of a move, and `rev-list` answers ancestry without a fetch for a commit it does not hold.
 */
export const SCOPE_STEP = `      # How much of the gate this commit owes. \`tested\`: a pull request merged as this very tree, and
      # its run was green (\`x ci tested\`). \`prose\`: nothing but root, docs/ and wiki/ markdown moved
      # since the nearest commit a green push run of the default branch proved — if a page here
      # renders those files, take their directory out of the pattern. Any doubt is \`full\`: every
      # part. So is a re-run, which is a person asking for the whole gate, and the weekly run.
      - id: scope
        shell: bash
        env:
          GH_TOKEN: \${{ github.token }}
          DEFAULT_BRANCH: \${{ github.event.repository.default_branch }}
        run: |
          scope=full
          base=''
          if [ "$GITHUB_EVENT_NAME:$GITHUB_RUN_ATTEMPT" = push:1 ]; then
            answer="$(bunx x ci tested --repo "$GITHUB_REPOSITORY" --json || true)"
            jq -r '.summary // empty' <<< "$answer" || true
            if [ "$(jq -r '.data.tested' <<< "$answer" || true)" = true ]; then scope=tested; fi
          fi
          case "$scope:$GITHUB_EVENT_NAME:$GITHUB_RUN_ATTEMPT" in
            full:push:1 | full:pull_request:1)
              green="$(gh api -X GET "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs" \\
                -f branch="$DEFAULT_BRANCH" -f event=push -f status=success -f per_page=50 \\
                --jq '.workflow_runs[].head_sha' || true)"
              if [ -n "$green" ] && [ "$(git rev-parse --is-shallow-repository)" = true ]; then
                ${fetchHistory('--filter=blob:none ')} || true
              fi
              if [ -n "$green" ]; then
                base="$(git rev-list HEAD | grep -m1 -xF "$green" || true)"
              fi
              if [ -n "$base" ]; then
                changed="$(git diff --name-only --no-renames "$base" HEAD)"
                if ! grep -qvE '^((docs|wiki)/.+|[^/]+)\\.md$' <<< "$changed"; then
                  scope=prose
                else
                  base=''
                fi
              fi
              ;;
          esac
          echo "scope: $scope\${base:+, prose alone since $base}"
          { echo "scope=$scope"; echo "base=$base"; } >> "$GITHUB_OUTPUT"
`;

/** The one runner a prose-only commit owes, between the gate it replaces and the verdict. */
export const proseJob = (setup: string): string => `
  # Prose alone since a proven commit: the steps that read prose, on one runner. Which they are is
  # \`x verify --changed\`'s own table, never a list typed here.
  prose:
    needs: plan
    if: needs.plan.outputs.scope == 'prose'
    runs-on: ${RUNS_ON}
    timeout-minutes: 20
    steps:
${setup}
      # \`--changed\` diffs against the merge base, which one commit of history does not hold. A
      # checkout that already has all of it (\`fetch-depth: 0\`) has nothing to fetch.
      - shell: bash
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
            ${fetchHistory('')}
          fi
      - run: bun run setup
      # \`unit\` reads the test Postgres, as in the gate.
      - run: |
          docker compose -f ${TEST_COMPOSE_PATH} up -d --wait postgres
          grep '^TEST_DATABASE_URL=' ${TEST_ENV_PATH} >> "$GITHUB_ENV"
      - env:
          BASE: \${{ needs.plan.outputs.base }}
        run: bun run verify --changed --base "$BASE"
`;

/**
 * What `contract-diff` compares with, for the part that runs it. A checkout one commit deep holds
 * neither the commit a branch left the default branch at nor the one before a push, and `origin/HEAD`
 * is how the step learns what that branch is called. A failed fetch is red, as a failed checkout is:
 * only a new app gets this file, so nothing green today turns red (`contract-diff` itself only says
 * it until the next major). Two bases that are not there are no failure: the first push, before the
 * branch GitHub calls the default exists, and a schedule, whose event names no repository.
 */
export const CONTRACT_BASE_STEP = `      # The contract as it was before this commit: \`contract-diff\` compares with it, and a checkout one
      # commit deep has neither it nor a name for the default branch. In a workflow without this
      # matrix, leave the \`if:\` out: it is false there and the step never runs.
      - if: contains(matrix.only, 'contract-diff')
        shell: bash
        env:
          GH_TOKEN: \${{ github.token }}
          BASE: \${{ github.base_ref || github.event.repository.default_branch || github.ref_name }}
        run: |
          authed() { git -c credential.helper= -c credential.helper='!gh auth git-credential' "$@"; }
          # 2 is a remote that answered without that branch: a repository's first push, its own base.
          found=0
          authed ls-remote --exit-code origin "refs/heads/$BASE" > /dev/null || found=$?
          if [ "$found" = 2 ]; then BASE="$GITHUB_REF_NAME"; fi
          deep=''
          if [ "$(git rev-parse --is-shallow-repository)" = true ]; then deep=--unshallow; fi
          if ! authed fetch -q \${deep:+"$deep"} origin "+refs/heads/$BASE:refs/remotes/origin/$BASE"; then
            echo "::error::the history of $BASE was not fetched, so contract-diff would compare this commit with itself. Re-run this job; on a runner of your own, install gh, which reads a private repository with the job's token"
            exit 1
          fi
          git remote set-head origin "$BASE"
`;

/** The gate job's condition. An output that is none of the three runs no part, and `verify` is red. */
export const GATE_CONDITION = `    if: needs.plan.outputs.scope == 'full'
`;

/** What \`verify\` waits on, when it runs, and the red it answers with when no part ran. */
export const VERDICT_CONDITION = `    # Skipped only where another job proved the tree: a green pull request run, or a green \`prose\`.
    # GitHub reports a skipped required check as passed, so every other ending runs this job, a plan
    # that died included. Require \`verify\` and no other: a skipped \`gate\` never reports its parts.
    needs: [plan, gate, prose]
    if: \${{ !cancelled() && needs.plan.result != 'skipped' && needs.plan.outputs.scope != 'tested' && needs.prose.result != 'success' }}
`;

/** \`verify\`'s first step. */
export const NO_PART_STEP = `      - if: needs.gate.result == 'skipped'
        shell: bash
        env:
          PLAN: \${{ needs.plan.result }}
          PROSE: \${{ needs.prose.result }}
        run: |
          echo "::error::no part of the gate ran (plan: $PLAN, prose: $PROSE) — the failed job's log says why"
          exit 1
`;
