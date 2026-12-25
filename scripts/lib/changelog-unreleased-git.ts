// The reads behind `changelog-unreleased.ts`: the diff since `origin/main` (`changed-files.ts`),
// the pending notes at that base and on disk, and the pull request's labels from `GITHUB_EVENT_PATH`.
// A pull request in CI (`GITHUB_BASE_REF` set, as `contract-diff` reads it) is refused on a gap;
// anywhere else the gap is reported and never blocks.

import type { GitRunner } from './base-ref';
import { textAt } from './base-ref';
import { changedSinceBase } from './changed-files';
import { UNRELEASED_PATH } from './changelog-format';
import { isNote, type Note } from './changelog-notes';
import { assembleChangelog, readChangelogFiles } from './changelog-store';
import { eventLabels, unreleasedGap } from './changelog-unreleased';
import type { Finding } from './log';
import { run } from './run';

type Env = Readonly<Record<string, string | undefined>>;

export interface UnreleasedCheck {
  readonly finding: Finding | undefined;
  /** A pull request in CI: the finding fails the gate. Locally it is a notice. */
  readonly blocking: boolean;
}

/** Whether this run judges a pull request: `GITHUB_BASE_REF` is set on exactly those runs. */
export const judgesPullRequest = (env: Env): boolean => (env['GITHUB_BASE_REF'] ?? '') !== '';

/** The labels on the event this run was started by; none when there is no payload to read. */
export async function runLabels(env: Env): Promise<readonly string[]> {
  const path = env['GITHUB_EVENT_PATH'];
  if (path === undefined || path === '') return [];
  try {
    return eventLabels(JSON.parse(await Bun.file(path).text()));
  } catch {
    // A payload that cannot be read carries no opt-out: the rule then asks for the line.
    return [];
  }
}

export async function unreleasedCheck(
  root: string,
  env: Env,
  runner: GitRunner = run,
): Promise<UnreleasedCheck> {
  const diff = await changedSinceBase(root, runner);
  const head = await readChangelogFiles(root);
  const before = async (path: string): Promise<string> =>
    diff.base === undefined ? '' : ((await textAt(root, diff.base, path, runner)) ?? '');
  // A note this change did not touch says the same on both sides.
  const kept = head.notes.filter((note) => !diff.changed.includes(note.path));
  const touched = await Promise.all(
    diff.changed
      .filter(isNote)
      .map(async (path): Promise<Note> => ({ path, text: await before(path) })),
  );
  const finding = unreleasedGap({
    changed: diff.base === undefined ? undefined : diff.changed,
    added: diff.added,
    base: assembleChangelog(await before(UNRELEASED_PATH), head.files, [...kept, ...touched]),
    head: assembleChangelog(head.unreleased, head.files, head.notes),
    labels: await runLabels(env),
  });
  return { finding, blocking: judgesPullRequest(env) };
}
