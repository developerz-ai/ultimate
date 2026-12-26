// What `contract-diff` says when CI could not read the published contract. The manifest at HEAD was
// committed beside the code it describes, so compared with that alone the step is green whatever
// broke. Said as a finding, with the line the workflow is missing.

import { errorDocsUrl } from '@ultimat3/core';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import { DEFAULT_REMOTE, fetchFixFor } from './affected-base';
import type { Finding } from './output';
import { inCi } from './verify-skip-ceiling';

type Env = Readonly<Record<string, string | undefined>>;

/** What kept the published contract from being read, and the command that makes it readable. */
export interface Unread {
  readonly why: string;
  readonly fix: string;
}

const OWN = `${MANIFEST_FILENAME} was read from the commit under test, which describes the code beside it whatever that broke`;

/** A command that has to be part of the workflow, as opposed to one that repairs a checkout once. */
export const asStep = (command: string): string =>
  `${command}   # in the workflow, a step of its own before the one that runs the gate`;

/**
 * One line for a push and a pull request alike. It asks the remote what its default branch is
 * called, so it is right on `main`, on `master` and on a branch beside either, and reaches far
 * enough back for a push of several commits. On a whole history it only names.
 */
export const BASE_FETCH = `git fetch --no-tags --deepen=100 ${DEFAULT_REMOTE} && git remote set-head ${DEFAULT_REMOTE} --auto`;

/**
 * For a push longer than that. Safe on a whole history, which `--unshallow` refuses. The longer push
 * still finds this line in the workflow already, so it names what has no limit too.
 */
export const DEEP_FETCH = `${asStep(`git fetch --no-tags --deepen=1000 ${DEFAULT_REMOTE}`)}; there already: fetch-depth: 0 on actions/checkout, which has no limit`;

/** For a commit a force push took off its branch: a remote gives it by name while it still has it. */
export const lostTip = (commit: string): string =>
  `git fetch --no-tags ${DEFAULT_REMOTE} ${commit}   # the commit the force push took off the branch; then the gate again. In a workflow: a step before the gate, with \${{ github.event.before }} for the commit`;

/** A checkout in which nothing but the commit under test could be read, and what is missing in it. */
export const selfCompared = (missing: string): Unread => ({
  why: `${missing}, so ${OWN}`,
  fix: asStep(BASE_FETCH),
});

/**
 * A pull request whose base already holds the commit under test: the ref was set to HEAD, or the
 * event is `pull_request_target`, which checks out the base. The fix never fetches the pull
 * request into that event: its code would run beside the secrets of the base.
 */
export const baseIsHead = (ref: string): Unread => ({
  why: `${ref} already holds the commit under test, so ${OWN}`,
  fix: `${asStep(fetchFixFor(ref))}; under pull_request_target the checkout is the base itself: run the gate on: pull_request`,
});

/** In CI only: on a laptop the file on disk is what the edit is measured against. */
export const noCheckout = (env: Env): Unread | undefined =>
  inCi(env)
    ? {
        why: `git reads no checkout here, so ${OWN}`,
        fix: 'git rev-parse --is-inside-work-tree   # must print true where the gate runs: git in the image before the checkout step, .git kept, and the safe.directory line git prints when it distrusts the owner',
      }
    : undefined;

/**
 * A finding on a step that stays green: red is a stricter gate verdict and waits on `next`
 * (wiki/Stability.md). Never a warning, which a green run prints as a number. `partly`: something
 * published was compared, and it was not all of it.
 */
export function unreadFinding({ why, fix }: Unread, partly: boolean): Finding {
  const code = 'X_MANIFEST_BREAKING';
  return {
    code,
    cause: `${partly ? 'not judged as a whole' : 'not judged, nothing was compared'}: ${why}`,
    fix,
    docs: errorDocsUrl(code),
    at: MANIFEST_FILENAME,
  };
}
