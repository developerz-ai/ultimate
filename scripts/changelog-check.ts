#!/usr/bin/env bun
// Enforce, as a gate rule, that the changelog's sections are well-formed — pending notes in
// `docs/changelog/unreleased/`, a file per change (`lib/changelog-notes.ts`), one `docs/changelog/<version>.md` per
// release, CHANGELOG.md the index (`lib/changelog-index.ts`) — that
// every migration count in wiki/Upgrading.md is read out of that major's OWN section, that each
// `BREAKING —` line names its Upgrading row one-to-one (`lib/changelog-pairing.ts`), and that each
// shipped guard template a release changed is named there with `x upgrade` (`lib/guard-refresh-*`),
// that a note retiring a workaround names its row (`changelog-check-workarounds.ts`), and that a
// pull request changing shipped source adds a pending note (`lib/changelog-unreleased.ts`).
//
// The gap this closes is at commit 8fe7c56d — `git show 8fe7c56d:CHANGELOG.md`. That is
// `release: 6.0.0`, the release script's OWN output: seven `BREAKING —` entries still under
// `## [Unreleased]`, a `## 6.0.0` holding six merge subjects and nothing else, and two `## 5.0.1`
// plus two `## 5.0.0` headings carried over from the two runs before it — while wiki/Upgrading.md
// already told the reader to read the `6.0.0` section.
//
// Read the TAG and none of that is visible: `git show v6.0.0:CHANGELOG.md` has the migration inside
// `## 6.0.0` and no duplicate `## ` heading, because v6.0.0 points at 93443aeb — a human repairing
// 8fe7c56d by hand. The tag is evidence of the repair, never of the defect, and the repair is what
// this file replaces. Two `### Fixed` blocks inside 6.0.0 (`v6.0.0:CHANGELOG.md:129` and `:139`)
// are what the hand pass missed.
//
// The count that should have caught it WAS derived — from the whole file — and a migration filed
// under the wrong heading is invisible to a whole-file count, because a misplaced entry only makes
// the number smaller. Per-section is the entire point of this file.
//
// HOW THE TOTAL ON wiki/Upgrading.md IS COUNTED (moved here from that page, a reader's page):
// - `[Unreleased]` is cut by the awk deliberately: a whole-file grep agrees only while that section
//   is empty, so it moved on every PR that landed a breaking change and moved BACK when the release
//   promoted the section. Corrected 2026-08-26, after it failed exactly that way.
// - Since the split (31.3.0) the grep reads `docs/changelog/*.md`, which holds released sections
//   only, so the awk is gone. `unreleased.md` still stands beside them, so the grep reads
//   `docs/changelog/[0-9]*.md` and never counts one.
// - The total is SMALLER than the entries that page walks: docs/changelog/ keeps 11.0.0 onwards
//   (`git show v10.0.0:CHANGELOG.md` has the rest) and the page keeps every major's row. The oldest
//   release file is the retention boundary (`retentionBoundary`); no count is asked for below it.
// - At a TAGGED commit the pending notes hold no `BREAKING —` line
//   (X_DOC_CHANGELOG_UNRELEASED_BREAKING): the release promotes the section, never appends one.
// - One row's count: `grep -cE '^(- \*\*|### )BREAKING —' docs/changelog/<version>.md`.
// - Both directions are compared: each row against its OWN section, the total against the file.
//
//   bun run scripts/changelog-check.ts [--json]

import { SUPERSEDED_WORKAROUNDS } from '../packages/cli/src/superseded';
import { workaroundFinding, workaroundGaps } from './changelog-check-workarounds';
import { parseScriptArgs } from './lib/args';
import { CHANGELOG_PATH, UPGRADING_PATH } from './lib/changelog-format';
import { indexFindings } from './lib/changelog-index';
import { noteFindings } from './lib/changelog-notes';
import { breakingBySection, checkPairing, pairingFinding } from './lib/changelog-pairing';
import { pendingFindings } from './lib/changelog-pending';
import type { Changelog, ChangelogSection } from './lib/changelog-sections';
import {
  FIRST_MIGRATABLE_MAJOR,
  isArchived,
  parseDerivedTotal,
  parseMigrationTable,
  parseUpgradeSections,
  retentionBoundary,
  UNRELEASED,
} from './lib/changelog-sections';
import { assembleChangelog, loadChangelog, readChangelogFiles } from './lib/changelog-store';
import { unreleasedCheck } from './lib/changelog-unreleased-git';
import { guardRefreshFindings } from './lib/guard-refresh-git';
import type { Finding } from './lib/log';
import { renderFinding, report } from './lib/log';
import { toPosix } from './lib/posix-path';
import { repoRoot, run } from './lib/run';
import { siteAt } from './lib/site-at';
import { stabilityChangelogFindings, todayUtc } from './lib/stability-findings';
import { claimGaps, treeClaims } from './lib/unreleased-claims';

const SCRIPT = 'changelog-check';

// The constants and parsers `lib/changelog-format.ts` and `lib/changelog-sections.ts` state once.
// Re-exported here for the callers that already name this module — `release-notes.ts`,
// `lib/release-changelog.ts`, `lib/changelog-pairing.test.ts`, this file's own test.
export { BREAKING_ENTRY, CHANGELOG_PATH, UPGRADING_PATH } from './lib/changelog-format';
export type { Changelog, ChangelogSection, MigrationRow } from './lib/changelog-sections';
export {
  isArchived,
  parseChangelog,
  parseDerivedTotal,
  parseMigrationTable,
  parseUpgradeSections,
  retentionBoundary,
} from './lib/changelog-sections';

export type ChangelogGapKind =
  | 'duplicate'
  | 'empty'
  // Not one released section was read: the changelog moved, or the reader looks in the wrong
  // place, and every rule below would pass on nothing. The count, pairing and claim rules all go
  // quiet on an empty list, so this is the one finding that says the list is empty.
  | 'no-releases'
  // A released section whose body is only the auto-generated `### Commits` block — `promoteUnreleased`
  // writes THAT shape when `unreleased.md` has no human-written notes, so a section whose body starts
  // with `### Commits` is the file saying "this release shipped with no release notes of its own".
  // One kind, separate from `empty`, because the edit (write the notes above the block) is not the
  // edit `empty` names (delete or merge) — the kind is what picks the `fix:` line.
  | 'commits-only'
  | 'unreleased-breaking'
  | 'count'
  // A row whose target section does not exist is NOT a stale count: there is no section to read a
  // count from, so the edit is to the row or to CHANGELOG.md. One kind per edit, because the kind
  // is what picks the `fix:` line.
  | 'unknown-section'
  | 'missing-row'
  // A row exists and the section it names does not. Distinct from `missing-row` because the edit is
  // the walkthrough itself, and distinct from `unknown-section`, which is about CHANGELOG.md.
  | 'missing-section'
  | 'total'
  | 'unscanned';

export interface ChangelogGap {
  readonly kind: ChangelogGapKind;
  readonly at: string;
  readonly detail: string;
}

export interface ChangelogInput {
  readonly changelog: Changelog;
  readonly upgrading: string;
  /** The version this commit is tagged as, when it is tagged — `undefined` between releases. */
  readonly taggedVersion?: string | undefined;
}

export function checkChangelog(input: ChangelogInput): readonly ChangelogGap[] {
  const gaps: ChangelogGap[] = [];
  const sections = input.changelog;
  const byVersion = new Map<string, ChangelogSection>();

  for (const section of sections) {
    const first = byVersion.get(section.version);
    if (first !== undefined) {
      gaps.push({
        kind: 'duplicate',
        at: `${section.file}:${section.line}`,
        detail: `a second \`## ${section.heading}\` — ${section.version} is already the section at ${first.file}:${first.line}`,
      });
      continue;
    }
    byVersion.set(section.version, section);
    if (section.released && !section.filled) {
      gaps.push({
        kind: 'empty',
        at: `${section.file}:${section.line}`,
        detail: `\`## ${section.heading}\` has no body, so the release it names says nothing`,
      });
    }
  }

  if (!sections.some((section) => section.released)) {
    gaps.push({
      kind: 'no-releases',
      at: 'docs/changelog/',
      detail:
        'holds no released `## X.Y.Z - YYYY-MM-DD` section, so every changelog rule read nothing',
    });
  }

  // The shape `promoteUnreleased` writes when `unreleased.md` is empty: the section's body holds only
  // the auto-generated `### Commits` block, with no human-written release notes above it. A
  // section whose body STARTS with `### Commits` is one, because legitimate release notes start with
  // their own subheading (`### Added`, `### Fixed`, ...). Reported once per affected section so each
  // editing step has its own finding; iterating released sections only — `unreleased.md` is the
  // place where the commit block is allowed to be the whole body, because its notes are not yet
  // written.
  for (const section of sections) {
    if (!section.released) continue;
    if (!section.body.startsWith('### Commits')) continue;
    gaps.push({
      kind: 'commits-only',
      at: `${section.file}:${section.line}`,
      detail: `\`## ${section.heading}\` body is the auto-generated \`### Commits\` block alone, so the release it names ships no human-written release notes`,
    });
  }

  const pending = breakingBySection(input.changelog).get(UNRELEASED) ?? [];
  const [stranded] = pending;
  if (input.taggedVersion !== undefined && stranded !== undefined) {
    gaps.push({
      kind: 'unreleased-breaking',
      at: `${stranded.file}:${stranded.line}`,
      detail: `${pending.length} \`BREAKING —\` ${pending.length === 1 ? 'entry sits' : 'entries sit'} in the pending notes at tag ${input.taggedVersion}, so the migration is not in ${input.taggedVersion}'s own section`,
    });
  }

  const rows = parseMigrationTable(input.upgrading);
  const single = rows.filter((row) => row.target !== undefined);
  if (single.length === 0) {
    gaps.push({
      kind: 'unscanned',
      at: UPGRADING_PATH,
      detail: 'no row sends the reader to a single version section, so this rule read nothing',
    });
    return gaps;
  }

  const boundary = retentionBoundary(sections);
  for (const row of single) {
    const section = byVersion.get(row.target ?? '');
    const actual = section?.breaking ?? 0;
    if (row.claimed === actual && section !== undefined) continue;
    // Archived on purpose: the section was deleted from CHANGELOG.md and the walkthrough kept.
    // Its count cannot be re-derived from a file that no longer carries it, and demanding one
    // would make trimming the changelog impossible without gutting the upgrade guide with it.
    if (section === undefined && isArchived(row.target ?? '', boundary)) continue;
    gaps.push(
      section === undefined
        ? {
            kind: 'unknown-section',
            at: `${UPGRADING_PATH}:${row.line}`,
            detail: `names a \`${row.target}\` section that docs/changelog/ has no file for`,
          }
        : {
            kind: 'count',
            at: `${UPGRADING_PATH}:${row.line}`,
            detail: `claims ${row.claimed} breaking entries; ${section.file} holds ${actual}`,
          },
    );
  }

  // The in-flight major's row: skipped until 2026-09-22, so "**10** so far" was checked by nobody
  // until the release. Its section IS the pending notes, and it must say what they hold now.
  for (const row of rows.filter((candidate) => candidate.unreleased)) {
    if (row.claimed === pending.length) continue;
    gaps.push({
      kind: 'count',
      at: `${UPGRADING_PATH}:${row.line}`,
      detail: `claims ${row.claimed} breaking entries so far; the pending notes hold ${pending.length}`,
    });
  }

  // Retained sections only — the aggregate row states what a `grep` over THIS file answers, and a
  // count that included archived majors could never be re-derived by the reader running it.
  const expectedTotal = single
    .filter((row) => byVersion.has(row.target ?? ''))
    .reduce((sum, row) => sum + (byVersion.get(row.target ?? '')?.breaking ?? 0), 0);
  for (const row of rows.filter((candidate) => candidate.aggregate)) {
    if (row.claimed === expectedTotal) continue;
    gaps.push({
      kind: 'count',
      at: `${UPGRADING_PATH}:${row.line}`,
      detail: `claims ${row.claimed} breaking entries in all; the per-major sections hold ${expectedTotal}`,
    });
  }

  // A major with no row is the 6.0.0 failure one step earlier: released, and no upgrade guide. A
  // major with a row and no SECTION is the same failure wearing the row as cover, which is how
  // 2.0.0 — the largest major this project has shipped — went six releases with no walkthrough.
  const walked = parseUpgradeSections(input.upgrading);
  for (const section of sections) {
    const major = /^(\d+)\.0\.0$/.exec(section.version)?.[1];
    if (major === undefined || Number.parseInt(major, 10) < FIRST_MIGRATABLE_MAJOR) continue;
    const hasRow = single.some((row) => row.target === section.version);
    if (!hasRow) {
      gaps.push({
        kind: 'missing-row',
        at: `${UPGRADING_PATH}:1`,
        detail: `${section.version} is a released major and no row sends the reader to its section`,
      });
    }
    // One edit per finding. A major with NEITHER a row nor a heading is one problem, and reporting
    // it as both hands the reader two fixes whose first steps contradict — write the row, write the
    // section. `missing-section` is the row-present case, which is what its own code documents.
    if (!hasRow || walked.has(section.version)) continue;
    gaps.push({
      kind: 'missing-section',
      at: `${UPGRADING_PATH}:1`,
      detail: `${section.version} is a released major and the page carries no \`→ ${section.version}, entry by entry\` heading, so the reader is sent to a section that does not exist`,
    });
  }

  const derived = parseDerivedTotal(input.upgrading);
  // RELEASED sections only, which is what the row it backs says: "every major section CHANGELOG.md
  // still carries". Summing the pending notes with them made the number move on every PR that landed a
  // breaking change and move BACK when the release promoted the section, so the doc could only be
  // right between merges — and the edit it demanded was to a number that the next release invalidates.
  const releasedTotal = sections.reduce(
    (sum, section) => (section.released ? sum + section.breaking : sum),
    0,
  );
  if (derived !== undefined && derived.claimed !== releasedTotal) {
    gaps.push({
      kind: 'total',
      at: `${UPGRADING_PATH}:${derived.line}`,
      detail: `promises the grep prints ${derived.claimed}; it prints ${releasedTotal}`,
    });
  }
  return gaps;
}

const RERUN = 'bun run scripts/changelog-check.ts --json';

export function changelogFinding(gap: ChangelogGap): Finding {
  if (gap.kind === 'no-releases') {
    return {
      code: 'X_DOC_CHANGELOG_SECTION_INVALID',
      cause: `${gap.at} ${gap.detail}`,
      fix: 'ls docs/changelog/   # run from the repository root; one X.Y.Z.md per release must be there',
      at: gap.at,
    };
  }
  if (gap.kind === 'duplicate' || gap.kind === 'empty') {
    return {
      code: 'X_DOC_CHANGELOG_SECTION_INVALID',
      cause: `${gap.at} ${gap.detail}`,
      fix: `edit ${siteAt(gap.at).path}:${siteAt(gap.at).line} — merge the two sections into one, or delete the generated one, then: ${RERUN}`,
      at: gap.at,
    };
  }
  if (gap.kind === 'commits-only') {
    return {
      code: 'X_DOC_CHANGELOG_SECTION_INVALID',
      cause: `${gap.at} ${gap.detail}`,
      // The edit is to the section, not to release tooling: write the human-written notes under the
      // same heading, above the auto-generated `### Commits` block `promoteUnreleased` will append
      // next. The "edit this file" fix-line form — a `fix:` the reader can paste into a `code_edit`
      // and act on without first reading another script.
      fix: `edit ${siteAt(gap.at).path}:${siteAt(gap.at).line} — write human-written release notes in this docs/changelog/ file, above the auto-generated \`### Commits\` block at the bottom, then: ${RERUN}`,
      at: gap.at,
    };
  }
  if (gap.kind === 'unreleased-breaking') {
    return {
      code: 'X_DOC_CHANGELOG_UNRELEASED_BREAKING',
      cause: `${gap.at} ${gap.detail}`,
      // `--dry-run` writes NOTHING (release.ts, `if (!dryRun)`), so naming it here handed the
      // reader a command that validates the promotion and does not perform it. Axiom 4 at the one
      // point it is read: state the edit, and say which command performs it and which only checks.
      fix: "grep -rn 'BREAKING' docs/changelog/unreleased*   # move those entries into the docs/changelog/ file of the tagged release the cause names, then: bun run scripts/changelog-check.ts --json — never --bump major, which cuts the NEXT major",
      at: gap.at,
    };
  }
  if (gap.kind === 'missing-row') {
    return {
      code: 'X_DOC_MIGRATION_COUNT_STALE',
      cause: `${gap.at} ${gap.detail}`,
      // The row does not exist, so there is no count to set — the edit is to write the row. A
      // literal path, never an interpolation: the fix-line rule reads these statically.
      fix: "grep -n 'section](#' wiki/Upgrading.md   # add a row to that summary table for the version the cause names, whose third cell reads '[the `X.Y.Z` section](#anchor-of-its-heading), in order', then: bun run scripts/changelog-check.ts --json",
      at: UPGRADING_PATH,
    };
  }
  if (gap.kind === 'missing-section') {
    return {
      code: 'X_DOC_MIGRATION_SECTION_MISSING',
      cause: `${gap.at} ${gap.detail}`,
      // A literal path, never an interpolation: the fix-line rule reads these statically.
      // No angle brackets: a fix line is pasted, and the test holds every one of them to that.
      fix: "grep -n 'entry by entry' wiki/Upgrading.md   # beside those, write the walkthrough under a heading of the form '## 1.x → 2.0.0, entry by entry' naming the version the cause names, one subsection per entry of that release in docs/changelog/, then: bun run scripts/changelog-check.ts --json",
      at: UPGRADING_PATH,
    };
  }
  if (gap.kind === 'unknown-section') {
    return {
      code: 'X_DOC_MIGRATION_COUNT_STALE',
      cause: `${gap.at} ${gap.detail}`,
      fix: `ls docs/changelog/   # point the row at ${gap.at} at a version listed here, or write the docs/changelog/ file it names, then: ${RERUN}`,
      at: gap.at,
    };
  }
  if (gap.kind === 'unscanned') {
    return {
      code: 'X_DOC_MIGRATION_UNSCANNED',
      cause: `${gap.at} ${gap.detail}`,
      // A literal path, never an interpolation: the fix-line rule reads these statically.
      fix: "git log -p -- wiki/Upgrading.md   # restore the summary table from history — each row reads '[the `X.Y.Z` section](#anchor-of-its-heading), in order'",
      at: UPGRADING_PATH,
    };
  }
  return {
    code: 'X_DOC_MIGRATION_COUNT_STALE',
    cause: `${gap.at} ${gap.detail}`,
    fix: `edit ${siteAt(gap.at).path}:${siteAt(gap.at).line} — set the count from the section it names, never from the whole file, then: ${RERUN}`,
    at: gap.at,
  };
}

/** The tag on THIS commit, when there is one — the only moment the pending notes must be migration-free. */
export async function taggedVersion(root: string): Promise<string | undefined> {
  const tags = await run(['git', 'tag', '--points-at', 'HEAD'], { cwd: root });
  if (!tags.ok) return undefined;
  return tags.output
    .split('\n')
    .map((line) => /^v(\d+\.\d+\.\d+)$/.exec(line.trim())?.[1])
    .find((version) => version !== undefined);
}

export async function changelogGaps(root: string): Promise<readonly ChangelogGap[]> {
  return checkChangelog({
    changelog: await loadChangelog(root),
    upgrading: await Bun.file(`${root}/${UPGRADING_PATH}`).text(),
    taggedVersion: await taggedVersion(root),
  });
}

/**
 * Every finding this rule contributes, for a caller that folds it into a gate step. The index
 * against the release files, the count rule above, the one-to-one pairing of each line with its row
 * (`lib/changelog-pairing.ts`), and the unreleased-claim rule.
 */
export const changelogFindings = async (root: string): Promise<readonly Finding[]> => {
  const read = await readChangelogFiles(root);
  const { index, unreleased, files } = read;
  const changelog = assembleChangelog(unreleased, files, read.notes);
  const upgrading = await Bun.file(`${root}/${UPGRADING_PATH}`).text();
  // Each file read ONCE, and every rule handed the same sections: two reads could see two versions.
  return [
    ...indexFindings(index, files),
    ...pendingFindings(unreleased),
    ...noteFindings(read),
    ...strayNotes(root),
    ...checkChangelog({ changelog, upgrading, taggedVersion: await taggedVersion(root) }).map(
      changelogFinding,
    ),
    ...checkPairing(changelog, upgrading).map(pairingFinding),
    ...claimGaps(await treeClaims(root, changelog)),
    // A shipped guard template that changed since the last release, or in it, is named on the page
    // with `x upgrade`, which migrates a vendored copy (`lib/guard-refresh-rows.ts`).
    ...(await guardRefreshFindings(root, changelog, upgrading)),
    // A note that retires a workaround names its `SUPERSEDED_WORKAROUNDS` row (`-workarounds.ts`).
    ...workaroundGaps(changelog, SUPERSEDED_WORKAROUNDS).map(workaroundFinding),
    // wiki/Stability.md's changelog rules: the major window, Highlights, no break on main.
    ...stabilityChangelogFindings(changelog, Bun.env, todayUtc()),
    // Shipped source with no new pending note — refused on a pull request in CI only.
    ...(await blockingUnreleased(root)),
  ];
};

/** A note in `.changes/`, where an older branch may still add one: nothing reads that folder. */
export function strayNotes(root: string): readonly Finding[] {
  const names = [...new Bun.Glob('.changes/*').scanSync({ cwd: root, dot: true, onlyFiles: false })]
    .map(toPosix)
    .sort();
  if (names.length === 0) return [];
  return [
    {
      code: 'X_DOC_CHANGELOG_SECTION_INVALID',
      cause: `${names.join(', ')}: nothing reads .changes/, so a note there would never reach a release`,
      fix: 'git mv .changes/*.md docs/changelog/unreleased/   # then: bun run scripts/changelog-check.ts --json',
      at: names[0] ?? '.changes',
    },
  ];
}

/** The unreleased-entry finding when it blocks: a pull request in CI (`GITHUB_BASE_REF`). */
const blockingUnreleased = async (root: string): Promise<readonly Finding[]> => {
  const check = await unreleasedCheck(root, Bun.env);
  return check.blocking && check.finding !== undefined ? [check.finding] : [];
};

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const findings = await changelogFindings(repoRoot());
  // Locally the unreleased-entry rule reports and never blocks: a branch mid-work owes its line
  // by the time it is a pull request, which is where the rule above refuses it.
  const local = await unreleasedCheck(repoRoot(), Bun.env);
  const notice = local.blocking || local.finding === undefined ? [] : [local.finding];
  report(
    {
      ok: findings.length === 0,
      script: SCRIPT,
      lines: notice.map(
        (finding) => `notice (blocks on a pull request):\n${renderFinding(finding)}`,
      ),
      summary:
        findings.length === 0
          ? `${CHANGELOG_PATH} and docs/changelog/ are well-formed and every ${UPGRADING_PATH} count is read from its own section`
          : `${findings.length} finding(s): the changelog and the upgrade guide disagree`,
      findings,
      data: { notices: notice },
    },
    args.json,
  );
}
