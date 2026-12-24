// Whether a major cut from `next` already shipped in `main`. A major merges as one squash, so git
// knows neither side holds the other and reports every file of it as a conflict (177 after 32.0.0).
// GitHub keeps the release PR's head, and the commit of `next` that head holds is what shipped.

import { RELEASE_SUBJECT } from './lib/release-subject';

/** Answers a git command's output, and throws when git could not: an unread fact is never "no". */
export type GitRead = (...args: readonly string[]) => Promise<string>;

export interface ShippedMajor {
  readonly version: string;
  readonly pr: string;
  /** The squash commit on `main`. */
  readonly commit: string;
  /** The newest commit of `next` that the release PR carried. */
  readonly tip: string;
}

const FIELD = '\x1f';
const MAJOR_PR = / (\d+\.0\.0) \(#(\d+)\)$/;

/** The major releases in a `%H<FIELD>%s` log, newest first. */
export const majorReleases = (log: string): readonly Omit<ShippedMajor, 'tip'>[] =>
  log.split('\n').flatMap((line) => {
    const [commit = '', subject = ''] = line.split(FIELD);
    const match = RELEASE_SUBJECT.test(subject) ? MAJOR_PR.exec(subject) : null;
    if (match === null) return [];
    return [{ commit, version: match[1] ?? '', pr: match[2] ?? '' }];
  });

/** The newest major on `main` that carried commits of HEAD which `main`'s history does not show. */
export async function shippedMajor(git: GitRead, main: string): Promise<ShippedMajor | undefined> {
  const base = await git('merge-base', 'HEAD', main);
  const log = await git('log', '--first-parent', `--format=%H${FIELD}%s`, `${base}..${main}`);
  for (const release of majorReleases(log)) {
    await git('fetch', '--quiet', '--no-tags', 'origin', `refs/pull/${release.pr}/head`);
    const tip = await git('merge-base', 'HEAD', 'FETCH_HEAD');
    // Behind the merge base: that release was cut from main and carried nothing of next.
    if ((await git('merge-base', tip, base)) !== tip) return { ...release, tip };
  }
  return undefined;
}

/**
 * One commit saying "`tip` shipped as `commit`": main's tree, both as parents. Merged into `next` it
 * gives the coming merge its true base, and what `next` added after the cut still merges over it.
 */
export const joinShipped = (git: GitRead, one: ShippedMajor): Promise<string> =>
  git(
    'commit-tree',
    `${one.commit}^{tree}`,
    '-p',
    one.tip,
    '-p',
    one.commit,
    '-m',
    `chore(next): ${one.version} shipped next as #${one.pr}`,
  );
