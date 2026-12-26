// The contract as it stood before this branch, or this push: what `contract-diff` compares with
// besides HEAD. At HEAD the manifest and the code agree by construction once `x manifest` is
// committed beside a break, so HEAD alone answers "nothing broke" about the commit that broke it.

import { renderFixShellArg } from '@ultimat3/core';
import type { Manifest } from '@ultimat3/manifest';
import { MANIFEST_FILENAME, parseManifest } from '@ultimat3/manifest';
import { DEFAULT_BASE, DEFAULT_REMOTE, defaultBase, fetchFixFor } from './affected-base';
import type { Runner } from './exec';
import { msg } from './messages';
import { pushStart } from './verify-contract-push';
import type { Unread } from './verify-contract-self';
import { DEEP_FETCH, lostTip, selfCompared } from './verify-contract-self';
import { inCi } from './verify-skip-ceiling';

type Env = Readonly<Record<string, string | undefined>>;

const file = MANIFEST_FILENAME;

/** A git call that answers `undefined` for every way of not answering — no binary included. */
export async function gitOut(root: string, runner: Runner, args: readonly string[]) {
  const result = await runner(['git', ...args], { cwd: root }).catch(() => undefined);
  return result?.ok === true ? result.stdout : undefined;
}

export interface PublishedBaseline {
  /** The manifest at the baseline. Absent: there is none to read, and `notice` says why. */
  readonly manifest?: Manifest;
  /** What the code is compared with, always said. */
  readonly notice: string;
  /** Set where CI could not read all that was published, beside a `manifest` when part of it was. */
  readonly unread?: Unread;
}

/** A published file that is no manifest: what it is, and the command that shows it. */
export const notManifest = (rev: string): Unread => ({
  why: msg('cli.verify.contract.notManifest', { file, rev }),
  fix: `git show ${renderFixShellArg(`${rev}:./${file}`, `<commit>:./${file}`)}`,
});

/** The questions one run asks of one checkout. */
function checkout(root: string, runner: Runner, ci: boolean) {
  const commit = async (rev: string) =>
    (await gitOut(root, runner, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]))?.trim();
  return {
    commit,
    /** The manifest at `rev`. No file there is nothing published; a damaged one is said, in CI. */
    at: async (rev: string, notice: string): Promise<PublishedBaseline> => {
      const text = await gitOut(root, runner, ['show', `${rev}:./${file}`]);
      if (text === undefined) return { notice };
      const manifest = parseManifest(text);
      if (manifest !== undefined) return { manifest, notice };
      return ci ? { notice, unread: notManifest(rev) } : { notice };
    },
    /**
     * Whether a commit came before HEAD, held here or not. Read off the commit itself: `HEAD^1` is
     * as absent behind a shallow boundary as before a first commit, and git calls a one-commit
     * clone shallow either way.
     */
    hasParent: async (): Promise<boolean> => {
      const raw = await gitOut(root, runner, ['cat-file', 'commit', 'HEAD']);
      return /^parent /m.test(raw?.split('\n\n', 1)[0] ?? '');
    },
    shallow: async (): Promise<boolean> =>
      (await gitOut(root, runner, ['rev-parse', '--is-shallow-repository']))?.trim() === 'true',
  };
}

type Checkout = ReturnType<typeof checkout>;

/** The commit before HEAD on the default branch: where a push of one commit started. */
async function previous({ commit, at, hasParent }: Checkout): Promise<PublishedBaseline> {
  const before = await commit('HEAD^1');
  if (before !== undefined) return at(before, msg('cli.verify.contract.previous', { file }));
  // The first commit of a repository: nothing was published before it.
  if (!(await hasParent())) return { notice: msg('cli.verify.contract.head', { file }) };
  return {
    notice: msg('cli.verify.contract.previousUnfetched', { file }),
    unread: selfCompared('this checkout holds one commit'),
  };
}

/**
 * A push to the default branch, against the commit it started from. Where that cannot be read, the
 * commit before HEAD, and why: a break in an earlier commit of the push is not seen then.
 */
async function pushed(repo: Checkout, env: Env): Promise<PublishedBaseline> {
  const start = await pushStart(env);
  if (start === undefined) return previous(repo);
  const { commit: from } = start;
  if (from === undefined) {
    const before = await previous(repo);
    const why = 'this push created the branch, so it started from no commit';
    return { ...before, notice: `${before.notice}\n${why}` };
  }
  const short = from.slice(0, 12);
  if ((await repo.commit(from)) !== undefined) {
    const notice = `baseline: ${file} at ${short}, the commit this push started from`;
    const started = await repo.at(from, notice);
    if (started.unread === undefined) return started;
    const before = await previous(repo);
    return { ...before, notice: `${notice}\n${before.notice}`, unread: started.unread };
  }
  const before = await previous(repo);
  const why = `this push started from ${short}, which is not in this checkout, so only its last commit was compared`;
  const notice = `${before.notice}\n${why}`;
  if (before.unread !== undefined) return { ...before, notice };
  // A whole history without it is a force push: no depth reaches the old tip, only its own name.
  const fix = (await repo.shallow()) ? DEEP_FETCH : lostTip(from);
  return { ...before, notice, unread: { why, fix } };
}

/**
 * Whether this build is a push to the branch `ref` names. Asked of the event: what is there now may
 * have been moved past HEAD, or off it, while the build waited.
 */
function pushedTo(ref: string, env: Env): boolean {
  const remote = `${DEFAULT_REMOTE}/`;
  const branch = ref.startsWith(remote) ? ref.slice(remote.length) : ref;
  return env['GITHUB_EVENT_NAME'] === 'push' && env['GITHUB_REF'] === `refs/heads/${branch}`;
}

/**
 * The merge base with the default branch, on a branch. On the default branch itself, in CI, the
 * commit the push started from: HEAD is what was pushed. On a laptop there, HEAD: the edit being
 * checked is the working tree's. Every way of not finding one is said, with the `git` command that
 * makes it reachable.
 */
export async function publishedBaseline(
  root: string,
  runner: Runner,
  env: Env,
): Promise<PublishedBaseline> {
  const ci = inCi(env);
  const repo = checkout(root, runner, ci);
  const headOnly = { notice: msg('cli.verify.contract.head', { file }) };
  const head = await repo.commit('HEAD');
  if (head === undefined) return headOnly;
  const ref = await defaultBase(runner, root).catch(() => DEFAULT_BASE);
  const tip = await repo.commit(ref);
  if (tip === undefined) {
    const wanted = ref === DEFAULT_BASE ? `${DEFAULT_REMOTE}/${DEFAULT_BASE}` : ref;
    const fix = fetchFixFor(wanted);
    const notice = msg('cli.verify.contract.baseUnfetched', { ref: wanted, file, fix });
    if (!ci || !(await repo.hasParent())) return { notice };
    return { notice, unread: selfCompared(`${wanted} is not in this checkout`) };
  }
  if (ci && pushedTo(ref, env)) return pushed(repo, env);
  const fork = (await gitOut(root, runner, ['merge-base', 'HEAD', ref]))?.trim();
  if (fork === undefined || fork === '') {
    return repo.at(tip, msg('cli.verify.contract.baseTip', { file, ref }));
  }
  if (fork !== head) return repo.at(fork, msg('cli.verify.contract.mergeBase', { file, ref }));
  return ci ? pushed(repo, env) : headOnly;
}
