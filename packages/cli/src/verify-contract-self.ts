// What `contract-diff` says when CI could not read the published contract. The manifest at HEAD was
// committed beside the code it describes, so compared with that alone the step is green whatever
// broke. The reason is one value, decided where the baseline is looked for; its sentence is here.

import { errorDocsUrl, renderFixShellArg } from '@ultimat3/core';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import { DEFAULT_REMOTE, fetchFixFor } from './affected-base';
import { msg } from './messages';
import type { Finding } from './output';

const file = MANIFEST_FILENAME;

/** What kept the published contract from being read, and the command that makes it readable. */
interface Said {
  readonly why: string;
  readonly fix: string;
}

const ITSELF = 'which describes the code beside it whatever that broke';
const OWN = `${file} was read from the commit under test, ${ITSELF}`;
const NO_OWN = `HEAD has no ${file} that can be read`;

/** A command that has to be part of the workflow, as opposed to one that repairs a checkout once. */
const asStep = (command: string): string =>
  `${command}   # in the workflow, a step of its own before the one that runs the gate`;

/**
 * One line for a push and a pull request alike. It asks the remote what its default branch is
 * called, so it is right on `main`, on `master` and on a branch beside either, and reaches far
 * enough back for a push of several commits. On a whole history it only names. HEAD is asked for by
 * name: git from 2.56 on deepens what it is asked for alone, and the merge commit of a pull request is
 * on no branch.
 */
export const BASE_FETCH = `git fetch --no-tags --deepen=100 ${DEFAULT_REMOTE} $(git rev-parse HEAD) '+refs/heads/*:refs/remotes/${DEFAULT_REMOTE}/*' && git remote set-head ${DEFAULT_REMOTE} --auto`;

/**
 * The commit itself, by its name: no depth reaches one a force push took off its branch, and any
 * depth is too short for some push. A branch a push has just made started from no commit.
 */
const startFetch = (commit: string): string =>
  `git fetch --no-tags ${DEFAULT_REMOTE} ${commit}   # the commit this push started from; then the gate again. In a workflow, a step before the gate: git fetch --no-tags ${DEFAULT_REMOTE} \${{ github.event.before }} || true   (or fetch-depth: 0 on actions/checkout, which holds it unless the push was forced)`;

/** Never the pull request into `pull_request_target`: its code would run beside the base's secrets. */
const baseFetch = (ref: string): string =>
  `${asStep(fetchFixFor(ref))}; under pull_request_target the checkout is the base itself: run the gate on: pull_request`;

const NO_CHECKOUT =
  'git rev-parse --is-inside-work-tree   # must print true where the gate runs: git in the image before the checkout step, .git kept, and the safe.directory line git prints when it distrusts the owner';

/** One sentence per reason. `Alone`: nothing stood in for what is missing, so nothing was compared. */
const REASONS = {
  noCheckout: () => ({
    why: `git reads no checkout here, so ${file} on disk was compared, ${ITSELF}`,
    fix: NO_CHECKOUT,
  }),
  noCheckoutAlone: () => ({
    why: `git reads no checkout here, and ${file} on disk is no manifest that can be read`,
    fix: NO_CHECKOUT,
  }),
  oneCommit: () => ({ why: `this checkout holds one commit, so ${OWN}`, fix: asStep(BASE_FETCH) }),
  defaultUnfetched: (ref) => ({
    why: `${ref} is not in this checkout, so ${OWN}`,
    fix: asStep(BASE_FETCH),
  }),
  /** The start of a push is known without it. What the branch broke before that is not. */
  defaultUnfetchedPush: (ref) => ({
    why: `${ref} is not in this checkout, so only this push was compared, and a break an earlier one of its branch made is not seen`,
    fix: asStep(BASE_FETCH),
  }),
  baseUnfetched: (ref) => ({
    why: msg('cli.verify.contract.selfCompared', { ref, file }),
    fix: asStep(fetchFixFor(ref)),
  }),
  baseUnfetchedAlone: (ref) => ({
    why: `${ref} is not fetched, and ${NO_OWN}`,
    fix: asStep(fetchFixFor(ref)),
  }),
  /** The ref was set to HEAD, or the event is `pull_request_target`, which checks out the base. */
  baseIsHead: (ref) => ({
    why: `${ref} already holds the commit under test, so ${OWN}`,
    fix: baseFetch(ref),
  }),
  baseIsHeadAlone: (ref) => ({
    why: `${ref} already holds the commit under test, and ${NO_OWN}`,
    fix: baseFetch(ref),
  }),
  startUnfetched: (commit) => ({
    why: `this push started from ${commit.slice(0, 12)}, which is not in this checkout, so only its last commit was compared`,
    fix: startFetch(commit),
  }),
  startUnfetchedAlone: (commit) => ({
    why: `this push started from ${commit.slice(0, 12)}, which is not in this checkout, and no ${file} can be read right before HEAD`,
    fix: startFetch(commit),
  }),
  /** A published file that is no manifest: what it is, and the command that shows it. */
  notManifest: (rev) => ({
    why: msg('cli.verify.contract.notManifest', { file, rev }),
    fix: `git show ${renderFixShellArg(`${rev}:./${file}`, `<commit>:./${file}`)}`,
  }),
} satisfies Readonly<Record<string, (at: string) => Said>>;

/** Why CI could not read all that was published. */
export interface Unread {
  readonly reason: keyof typeof REASONS;
  /** The ref or the commit it is about; nothing where there is no checkout to name one in. */
  readonly at: string;
}

export const said = ({ reason, at }: Unread): Said => REASONS[reason](at);

/**
 * A finding on a step that stays green: red is a stricter gate verdict and waits on `next`
 * (wiki/Stability.md). Never a warning, which a green run prints as a number. `partly`: something
 * published was compared, and it was not all of it.
 */
export function unreadFinding(unread: Unread, partly: boolean): Finding {
  const { why, fix } = said(unread);
  const code = 'X_MANIFEST_BREAKING';
  return {
    code,
    cause: `${partly ? 'not judged as a whole' : 'not judged, nothing was compared'}: ${why}`,
    fix,
    docs: errorDocsUrl(code),
    at: MANIFEST_FILENAME,
  };
}
