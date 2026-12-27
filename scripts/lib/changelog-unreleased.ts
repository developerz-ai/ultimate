// `changelog-check`'s UNRELEASED-ENTRY rule: a change to shipped `packages/*/src` code (no test, no
// fixture, no README) adds at least one bullet to the pending notes, in a file of its own under
// `docs/changelog/unreleased/` or in `unreleased.md`, compared against where the branch left
// `origin/main`. The 31.28.0 release PR (#1153) was refused at the last step with
// `X_CHANGELOG_HIGHLIGHTS_MISSING`: the PRs before it shipped code and wrote no line.

import { NOTES_DIR } from './changelog-format';
import { BULLET } from './changelog-pending';
import { type Changelog, UNRELEASED } from './changelog-sections';
import { CHANGELOG_DIR } from './changelog-store';
import type { Finding } from './log';
import { NEVER_A_RELEASE } from './release-due-ships';

/** The opt-out: a pull-request label, read from the event payload CI already holds. */
export const NO_CHANGELOG_LABEL = 'no-changelog';

/** Shipped source: under a package's `src/`, and no test, fixture or prose. */
export const isShippedSource = (path: string): boolean =>
  /^packages\/[^/]+\/src\//.test(path) && !NEVER_A_RELEASE.some((pattern) => pattern.test(path));

/** A release's own notes file: the diff that ships the pending notes and empties their file. */
export const isReleaseNotes = (path: string): boolean =>
  new RegExp(`^${RegExp.escape(CHANGELOG_DIR)}/\\d+\\.\\d+\\.\\d+\\.md$`).test(path);

/** The pending bullets of a changelog, trimmed. */
const entries = (changelog: Changelog): ReadonlySet<string> => {
  const section = changelog.find((one) => one.version === UNRELEASED);
  return new Set((section?.lines ?? []).map((line) => line.trim()).filter((l) => BULLET.test(l)));
};

/** The pending bullets `head` holds that `base` did not — what this change wrote. */
export function addedUnreleasedEntries(base: Changelog, head: Changelog): readonly string[] {
  const had = entries(base);
  return [...entries(head)].filter((line) => !had.has(line));
}

/** The label names on a `pull_request` event payload; anything else holds none. */
export function eventLabels(payload: unknown): readonly string[] {
  if (typeof payload !== 'object' || payload === null) return [];
  const pr: unknown = Reflect.get(payload, 'pull_request');
  if (typeof pr !== 'object' || pr === null) return [];
  const labels: unknown = Reflect.get(pr, 'labels');
  if (!Array.isArray(labels)) return [];
  return labels.flatMap((label: unknown) => {
    const name: unknown =
      typeof label === 'object' && label !== null ? Reflect.get(label, 'name') : undefined;
    return typeof name === 'string' ? [name] : [];
  });
}

export interface UnreleasedInput {
  /** Every path the change touched, against the base; `undefined` when no base could be read. */
  readonly changed: readonly string[] | undefined;
  /** The paths the base does not have at all. */
  readonly added: readonly string[];
  /** The changelog at the base (empty when it had no pending notes) and in the working tree. */
  readonly base: Changelog;
  readonly head: Changelog;
  readonly labels: readonly string[];
}

export const UNRELEASED_FIX = `git diff --name-only origin/main -- 'packages/*/src'   # then write ${NOTES_DIR}/ and your branch's name, each "/" as "-", with .md: "### Added", "### Changed" or "### Fixed", a blank line, one "- " line: what a user of those packages sees; a change no user sees takes the label instead: gh pr edit --add-label no-changelog, then push again (the label is read from the run's event)`;

/** The one finding this rule makes, or `undefined` when the change owes no line or wrote one. */
export function unreleasedGap(input: UnreleasedInput): Finding | undefined {
  if (input.labels.includes(NO_CHANGELOG_LABEL)) return undefined;
  if (input.changed === undefined) {
    return {
      code: 'X_CHANGELOG_UNRELEASED_EMPTY',
      cause:
        'this checkout has no origin/main, so the change could not be diffed and whether it owes a line in the changelog is unknown — refused rather than read as owing none',
      fix: 'git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main   # then rerun: bun run changelog-check --json',
      at: NOTES_DIR,
    };
  }
  if (input.added.some(isReleaseNotes)) return undefined;
  const shipped = input.changed.filter(isShippedSource);
  if (shipped.length === 0) return undefined;
  if (addedUnreleasedEntries(input.base, input.head).length > 0) return undefined;
  const named = shipped.slice(0, 5).join(', ');
  const more = shipped.length > 5 ? ` and ${String(shipped.length - 5)} more` : '';
  return {
    code: 'X_CHANGELOG_UNRELEASED_EMPTY',
    cause: `this change edits shipped source (${named}${more}) and adds no note in ${NOTES_DIR}/, so the release that ships it has nothing to say about it — the 31.28.0 release PR was refused for exactly that (X_CHANGELOG_HIGHLIGHTS_MISSING)`,
    fix: UNRELEASED_FIX,
    at: NOTES_DIR,
  };
}
