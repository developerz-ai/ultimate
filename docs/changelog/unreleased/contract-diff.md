### Added

- `@ultimat3/cli`: `x upgrade` and `x doctor` name the workflow that gives `contract-diff` nothing to compare. A job in `.github/workflows/` that runs the gate over a checkout of one commit is named with the file, the job and the step to paste above the gate. It is advice and no edit is owed: `x upgrade` prints it in words of its own and lists it in `data.advice[]`, apart from `doctorWarnings[]`; a checkout with `persist-credentials: false` gets a step that brings the job's token. A workflow that fetches its base, or checks out the whole history, is not named (#1977).

### Changed

- `@ultimat3/cli`: `contract-diff` says when it compared nothing. A CI job that checks out one commit has no contract to compare with but the one that commit carries, so the step was green whatever broke: a pull request got a warning, printed as a number, and a push a line in the output of the step, which a green step does not print. Now both print `X_MANIFEST_BREAKING` with `not judged, nothing was compared` and the line the workflow is missing, also where git reads no checkout at all, and where the base of a pull request already holds the commit under test, as under `pull_request_target`. The step stays green, a repository's first commit prints nothing, and so does a laptop. `steps[].warnings` of `x verify --json` no longer holds that line for a pull request: it is in `steps[].findings` (#1977).
- `x new`: the CI step that fetches what `contract-diff` compares with is red when the fetch fails. It printed a warning and the gate went on to compare the commit with itself. A repository's first push and the weekly run, whose event names no default branch, pass (#1977).

### Fixed

- `@ultimat3/cli`: in CI, `contract-diff` compares a push to the default branch with the commit the push started from. It compared the last commit of the push with the one before it, so a break in an earlier one was never seen. A push whose start the checkout does not reach is told so and compared as before, a force push too, with the `git fetch` that brings the commit it took off the branch; the build of a push is judged by that push also when the branch has been moved since; and a manifest there that cannot be read is a finding, where it was silence. Both leave the step green. A pushed tag is still compared with the commit before it (#1977).
- `@ultimat3/cli`: a warning of `contract-diff` is printed whole on a green run: a break since the published contract, or a policy that moved in a way no manifest can judge. Both were a number, `1 warning(s)`.
- Wiki, Upgrading: the 33.3.0 row on CI that checks out one commit has the line for a workflow that runs the gate on `push` as well, and says to leave the step's `if:` out in a job with no matrix (#1969).
