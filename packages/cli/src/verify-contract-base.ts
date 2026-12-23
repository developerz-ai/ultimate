// The contract as it stood before this branch, or this push: what `contract-diff` compares with
// besides HEAD. At HEAD the manifest and the code agree by construction once `x manifest` is
// committed beside a break, so HEAD alone answers "nothing broke" about the commit that broke it.

import type { Manifest } from '@ultimat3/manifest';
import { isManifest, MANIFEST_FILENAME } from '@ultimat3/manifest';
import { DEFAULT_BASE, DEFAULT_REMOTE, defaultBase, fetchFixFor } from './affected-base';
import type { Runner } from './exec';
import { msg } from './messages';
import { inCi } from './verify-skip-ceiling';

type Env = Readonly<Record<string, string | undefined>>;

const file = MANIFEST_FILENAME;

/** A git call that answers `undefined` for every way of not answering — no binary included. */
export async function gitOut(root: string, runner: Runner, args: readonly string[]) {
  const result = await runner(['git', ...args], { cwd: root }).catch(() => undefined);
  return result?.ok === true ? result.stdout : undefined;
}

export const parsedManifest = (text: string): Manifest | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    return isManifest(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export interface PublishedBaseline {
  /** The manifest at the baseline. Absent: there is none to read, and `notice` says why. */
  readonly manifest?: Manifest;
  /** What the code is compared with, always said. */
  readonly notice: string;
}

/**
 * The merge base with the default branch, on a branch. On the default branch itself, in CI, the
 * commit before HEAD: that build is a push, and HEAD is what was pushed. On a laptop there, HEAD:
 * the edit being checked is the working tree's. Every way of not finding one is said, with the
 * `git` command that makes it reachable.
 */
export async function publishedBaseline(
  root: string,
  runner: Runner,
  env: Env,
): Promise<PublishedBaseline> {
  const headOnly = { notice: msg('cli.verify.contract.head', { file }) };
  const commit = async (rev: string) =>
    (await gitOut(root, runner, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]))?.trim();
  const at = async (rev: string, notice: string): Promise<PublishedBaseline> => {
    const text = await gitOut(root, runner, ['show', `${rev}:./${file}`]);
    const manifest = text === undefined ? undefined : parsedManifest(text);
    return manifest === undefined ? { notice } : { manifest, notice };
  };
  const head = await commit('HEAD');
  if (head === undefined) return headOnly;
  const ref = await defaultBase(runner, root).catch(() => DEFAULT_BASE);
  const tip = await commit(ref);
  if (tip === undefined) {
    const wanted = ref === DEFAULT_BASE ? `${DEFAULT_REMOTE}/${DEFAULT_BASE}` : ref;
    const fix = fetchFixFor(wanted);
    return { notice: msg('cli.verify.contract.baseUnfetched', { ref: wanted, file, fix }) };
  }
  const fork = (await gitOut(root, runner, ['merge-base', 'HEAD', ref]))?.trim();
  if (fork === undefined || fork === '') {
    return at(tip, msg('cli.verify.contract.baseTip', { file, ref }));
  }
  if (fork !== head) return at(fork, msg('cli.verify.contract.mergeBase', { file, ref }));
  if (!inCi(env)) return headOnly;
  const before = await commit('HEAD^1');
  if (before !== undefined) return at(before, msg('cli.verify.contract.previous', { file }));
  const shallow = await gitOut(root, runner, ['rev-parse', '--is-shallow-repository']);
  return shallow?.trim() === 'true'
    ? { notice: msg('cli.verify.contract.previousUnfetched', { file }) }
    : headOnly;
}
