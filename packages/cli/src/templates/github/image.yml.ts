// The image half of what `x new` writes under `.github/`: publish `docker/Dockerfile`, only for a
// commit `ci.yml` already passed on the default branch, to the repository's own GitHub Container
// Registry — or to the one its variables name, so another registry is never a fork of this file.
//
// It runs no gate of its own — a second gate is a second definition of one — and it deploys
// nothing: the image digest is the handoff, axiom 7's one deploy artifact.

import { CHECKOUT } from './actions';
import { DEFAULT_RUNNER } from './runner';

/** Where the workflow lands, beside the gate it waits on. */
export const IMAGE_WORKFLOW_PATH = '.github/workflows/image.yml';

/** The Dockerfile `containerFiles` writes — the one image every role runs. */
export const IMAGE_DOCKERFILE = 'docker/Dockerfile';

/** `gate` is the `name:` of the workflow whose verdict this one waits on — `ci.yml`'s own. */
export const imageWorkflow = (gate: string): string => `name: image

# Builds ${IMAGE_DOCKERFILE} and pushes it to ghcr.io/<owner>/<repo>, tagged \`sha-<7>\` and the full
# commit SHA — never \`latest\`, a pointer a late run moves backwards. GHCR takes the job's own
# token, so there is nothing to create. Another registry is these settings, never an edit here:
#
#   gh variable set IMAGE_REGISTRY --body registry.example.com   # the host, no scheme and no path
#   gh variable set IMAGE_REPOSITORY --body team/app             # unset: <owner>/<repo>
#   gh variable set IMAGE_REGISTRY_USERNAME --body ci
#   gh secret set IMAGE_REGISTRY_PASSWORD                        # prompts for it
#
# A registry that mints its password per run needs a login step of its own in place of the one below.
#
# Triggered by \`${gate}\` FINISHING, never by the push both would start from: a second
# workflow on the same push is not a dependency, and this one must publish only what the gate
# judged. A \`workflow_run\` has no branch filter here for the reason ci.yml's \`on:\` has none —
# \`x new\` never decided what the default branch is called — so the job's \`if:\` asks GitHub.
on:
  workflow_run:
    workflows: [${gate}]
    types: [completed]

# One publish per commit, never cancelled mid-push: a half-pushed manifest is worse than a queue.
concurrency:
  group: image-\${{ github.event.workflow_run.head_sha }}
  cancel-in-progress: false

permissions:
  contents: read
  packages: write

jobs:
  publish:
    # A green gate, from a push (never a fork's pull request, whose head would build with a
    # registry token in scope), to the default branch of THIS repository.
    if: >-
      github.event.workflow_run.conclusion == 'success' &&
      github.event.workflow_run.event == 'push' &&
      github.event.workflow_run.head_branch == github.event.repository.default_branch &&
      github.event.workflow_run.head_repository.full_name == github.repository
    # NOT \`vars.CI_RUNNER\`: the gate may move to any runner, but this job needs bash (\`\${SHA::7}\`,
    # \`\${GITHUB_REPOSITORY,,}\`) and a Docker daemon, and a Windows or self-hosted label may have
    # neither — a green gate would then publish nothing. The free GitHub-hosted Linux runner has both.
    runs-on: ${DEFAULT_RUNNER}
    env:
      REGISTRY: \${{ vars.IMAGE_REGISTRY || 'ghcr.io' }}
    defaults:
      run:
        shell: bash
    timeout-minutes: 30
    steps:
      # The commit the gate judged, not the tip of the branch when this run started.
      - uses: ${CHECKOUT}
        with:
          ref: \${{ github.event.workflow_run.head_sha }}
          persist-credentials: false
      # A registry refuses an upper-case path, and \`github.repository\` keeps the owner's case.
      - name: name the image
        id: image
        env:
          SHA: \${{ github.event.workflow_run.head_sha }}
          REPOSITORY: \${{ vars.IMAGE_REPOSITORY || github.repository }}
        run: |
          if [[ ! "$REGISTRY" =~ ^[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
            echo "::error::IMAGE_REGISTRY is '$REGISTRY', not a registry host — gh variable set IMAGE_REGISTRY --body registry.example.com"
            exit 1
          fi
          repo="$REGISTRY/\${REPOSITORY,,}"
          {
            echo "short=\${repo}:sha-\${SHA::7}"
            echo "full=\${repo}:\${SHA}"
          } >> "$GITHUB_OUTPUT"
      # The plain docker CLI every GitHub-hosted runner ships — no third-party action holds the
      # credential. The job's own token goes to ghcr.io and to no other host.
      - name: log in to the registry
        env:
          USERNAME: \${{ vars.IMAGE_REGISTRY_USERNAME }}
          PASSWORD: \${{ secrets.IMAGE_REGISTRY_PASSWORD }}
          JOB_TOKEN: \${{ github.token }}
        run: |
          if [ "$REGISTRY" = ghcr.io ]; then
            USERNAME="\${USERNAME:-$GITHUB_ACTOR}"
            PASSWORD="\${PASSWORD:-$JOB_TOKEN}"
          fi
          if [ -z "$USERNAME" ] || [ -z "$PASSWORD" ]; then
            echo "::error::IMAGE_REGISTRY is '$REGISTRY' and its credential is not set — gh variable set IMAGE_REGISTRY_USERNAME --body <user> && gh secret set IMAGE_REGISTRY_PASSWORD"
            exit 1
          fi
          printf '%s' "$PASSWORD" | docker login "$REGISTRY" -u "$USERNAME" --password-stdin
      # BUILD_ID is the commit, the stamp ${IMAGE_DOCKERFILE} documents.
      - name: build
        env:
          SHA: \${{ github.event.workflow_run.head_sha }}
          SHORT: \${{ steps.image.outputs.short }}
          FULL: \${{ steps.image.outputs.full }}
        run: docker build -f ${IMAGE_DOCKERFILE} --build-arg "BUILD_ID=$SHA" -t "$SHORT" -t "$FULL" .
      - name: push
        env:
          SHORT: \${{ steps.image.outputs.short }}
          FULL: \${{ steps.image.outputs.full }}
        run: |
          docker push "$SHORT"
          docker push "$FULL"
`;
