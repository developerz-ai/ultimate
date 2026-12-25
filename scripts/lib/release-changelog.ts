// The pending notes promoted to the version being released — its own `docs/changelog/X.Y.Z.md` and
// a row in the CHANGELOG.md index — and the date it is stamped with. The
// changelog half of `scripts/release.ts`, split out so that script stays under the size ceiling.

import { CHANGELOG_PATH, NOTES_DIR, UNRELEASED_PATH } from './changelog-format';
import { withReleaseTable } from './changelog-index';
import { EMPTY_UNRELEASED, pendingBody } from './changelog-pending';
import { type Changelog, parseChangelog, UNRELEASED } from './changelog-sections';
import { type ChangelogFile, versionFile } from './changelog-store';
import type { Finding } from './log';
import { withSecurityException } from './major-window';

/**
 * The commit subjects go INSIDE the promoted section, under a heading no hand-written section uses.
 * Generating `### Added` / `### Fixed` / `### Changed` was how a release ended up with two
 * `### Fixed` blocks in one section — the generated one below the hand-written one, saying the same
 * thing in worse words.
 */
export const commitBlock = (subjects: readonly string[]): readonly string[] =>
  subjects.length === 0
    ? []
    : ['### Commits', '', ...subjects.map((subject) => `- ${subject}`), ''];

/**
 * PROMOTE, never append. The pending notes ARE the release notes — hand-written as each change
 * lands, migration and all — so they become the version's own file, `CHANGELOG.md` gains the row,
 * and the caller removes each note and resets `docs/changelog/unreleased.md` to its title.
 *
 * What appending produced is commit 8fe7c56d — `git show 8fe7c56d:CHANGELOG.md`, this script's own
 * output for `release: 6.0.0`: seven `BREAKING —` entries still under `## [Unreleased]`, a
 * `## 6.0.0` holding six merge subjects and nothing else, and two `## 5.0.1` plus two `## 5.0.0`
 * headings left by the two runs before it — an auto section above a hand-written one, same version.
 * `wiki/Upgrading.md` pointed at the `6.0.0` section throughout.
 *
 * `git show v6.0.0:CHANGELOG.md` does NOT show this: the tag points at 93443aeb, a human repairing
 * 8fe7c56d by hand. Read the tag and the bug is invisible; read 8fe7c56d and it is the whole diff.
 *
 * Promotion cannot produce either shape ON ITS OWN, but it can be ASKED for a version that already
 * has its file — `--version 6.0.0` re-run after a botched release. That is refused, not written:
 * `checkChangelog` would red on the result after 47 manifests and the chart had already moved.
 *
 * `--security` records its advisory in the new file. The `changelog` returned is the after-state
 * every later step reads (the Stability page's next-window line).
 */
export function promoteUnreleased(input: {
  readonly index: string;
  readonly changelog: Changelog;
  readonly version: string;
  readonly date: string;
  readonly subjects: readonly string[];
  readonly security?: string | undefined;
}):
  | { readonly index: string; readonly file: ChangelogFile; readonly changelog: Changelog }
  | { readonly findings: readonly Finding[] } {
  // The loaded sections, not a regex of this file's own: what counts as "the 6.0.0 section" is the
  // gate's question, and two answers to it is how a release passes here and reds there.
  const held = input.changelog.find((section) => section.version === input.version);
  if (held !== undefined) {
    return {
      findings: [
        {
          code: 'X_DOC_CHANGELOG_SECTION_INVALID',
          cause: `${held.file}:${held.line} already holds \`## ${held.heading}\`, so promoting the pending notes to ${input.version} would write a second section for one version`,
          fix: `bun run scripts/release.ts --bump patch --dry-run --json   # a version docs/changelog/ does not hold yet; or delete ${held.file} if that release never shipped`,
          at: `${held.file}:${held.line}`,
        },
      ],
    };
  }
  if (input.index.trim() === '') {
    return {
      findings: [
        {
          code: 'X_DOC_CHANGELOG_SECTION_INVALID',
          cause: `${CHANGELOG_PATH} is missing or empty, so ${input.version} has no index to add its row to`,
          fix: 'git checkout HEAD -- CHANGELOG.md',
          at: CHANGELOG_PATH,
        },
      ],
    };
  }
  const pending = input.changelog.find((section) => section.version === UNRELEASED);
  const body = pendingBody(pending?.lines ?? []);
  const commits = commitBlock(input.subjects);
  if (body.length === 0 && commits.length === 0) {
    return {
      findings: [
        {
          code: 'X_DOC_CHANGELOG_SECTION_INVALID',
          cause: `no note is pending and no commit landed since the previous tag, so ${input.version} would ship a section that says nothing`,
          fix: `git log --oneline -20   # write the release notes in a .md file under ${NOTES_DIR}/, then run this again`,
          at: NOTES_DIR,
        },
      ],
    };
  }
  const section = [`## ${input.version} - ${input.date}`, ''];
  if (body.length > 0) section.push(...body.split('\n'), '');
  section.push(...commits);
  const path = versionFile(input.version);
  const text = `${withSecurityException(section.join('\n'), input.version, input.security).trimEnd()}\n`;
  // The after-state: nothing pending, the new release, then every release before it.
  const changelog = [
    ...parseChangelog(EMPTY_UNRELEASED, UNRELEASED_PATH),
    ...parseChangelog(text, path),
    ...input.changelog.filter((one) => one.released),
  ];
  return { index: withReleaseTable(input.index, changelog), file: { path, text }, changelog };
}

/**
 * `en-CA` is ISO-8601 by locale, and the zone is stated because nothing here may format a date
 * without one. UTC, so a release cut at 23:00 in one timezone is not dated a day apart from the tag.
 */
export const releaseDate = (at: Date): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
