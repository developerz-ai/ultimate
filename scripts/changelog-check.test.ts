// Every rule in changelog-check.ts, each proved against a fixture that violates exactly it — and
// then the whole rule set against the two files this repo really ships, which is the assertion that
// makes it a gate rather than a demo.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import type { ChangelogGapKind } from './changelog-check';
import {
  BREAKING_ENTRY,
  changelogFinding,
  changelogFindings,
  checkChangelog,
  parseChangelog,
  parseDerivedTotal,
  parseMigrationTable,
  taggedVersion,
  UPGRADING_PATH,
} from './changelog-check';
import { loadChangelog } from './lib/changelog-store';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

// Reads the real tree, so it runs on the repo-scan backstop rather than Bun's 5000ms
// default — see `REPO_SCAN_TIMEOUT_MS`. A backstop, not an assertion: nothing here is meant
// to take minutes, and a test that does has hung.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

/** A file that passes every rule. Each test breaks one thing in it and nothing else. */
const GOOD_CHANGELOG = `# Changelog

Preamble.

# Unreleased

- a pending fix.

## 2.0.0 - 2026-08-17

### Changed

- **BREAKING — one thing moved.** Do the edit.
- **BREAKING — another thing moved.** Do the other edit.

## 1.0.0 - 2026-08-10

First release.
`;

const GOOD_UPGRADING = `# Upgrading

| From → to | Breaking entries | Read |
|---|---|---|
| 1.x → 2.0.0 | **2** | the \`2.0.0\` section, in order |
| 1.x → 2.0.0 | **2** | all one sections, oldest first |

\`\`\`sh
cat docs/changelog/*.md | grep -cE '^(- \\*\\*|### )BREAKING —'
# 2 As of 2026-08
\`\`\`

## 1.x → 2.0.0, entry by entry

The section the row above sends the reader to.
`;

/** The rule takes parsed sections; every fixture here is one CHANGELOG.md's text. */
const check = (input: {
  readonly changelog: string;
  readonly upgrading: string;
  readonly taggedVersion?: string | undefined;
}) => checkChangelog({ ...input, changelog: parseChangelog(input.changelog) });

const kinds = (changelog: string, upgrading: string, taggedVersion?: string): readonly string[] =>
  check({ changelog, upgrading, taggedVersion }).map((gap) => gap.kind);

describe('parsing', () => {
  test('a section owns the lines under its heading, and knows its own breaking count', () => {
    const sections = parseChangelog(GOOD_CHANGELOG);
    expect(sections.map((section) => section.version)).toEqual(['unreleased', '2.0.0', '1.0.0']);
    expect(sections.map((section) => section.breaking)).toEqual([0, 2, 0]);
    expect(sections[1]?.line).toBe(9);
  });

  // The anchor is the rule: three sub-bullets under one entry are ONE entry, which is what makes
  // 6.0.0's ten `BREAKING —` lines the seven entries wiki/Upgrading.md counts.
  test('an indented BREAKING sub-bullet belongs to the entry above it', () => {
    expect(BREAKING_ENTRY.test('- **BREAKING — a thing.** edit')).toBe(true);
    expect(BREAKING_ENTRY.test('### BREAKING — a thing')).toBe(true);
    expect(BREAKING_ENTRY.test('  - **BREAKING — a detail.** edit')).toBe(false);
  });

  test('a row is read by where it sends the reader, not by its position', () => {
    const rows = parseMigrationTable(GOOD_UPGRADING);
    expect(rows.map((row) => row.target)).toEqual(['2.0.0', undefined]);
    expect(rows.map((row) => row.aggregate)).toEqual([false, true]);
    expect(rows[0]?.claimed).toBe(2);
  });

  test('the derived total counts RELEASED sections only', () => {
    // A whole-file sum agrees with the page only while nothing is pending, so every PR that
    // landed a breaking change turned this red and the repair was a number the next release
    // invalidates — the release PROMOTES the section, it does not append one, so the total is
    // unchanged by a release and must be unchanged by the work leading to it.
    const pending = GOOD_CHANGELOG.replace(
      '- a pending fix.',
      '- **BREAKING — a third thing moved.** Do the third edit.',
    );
    expect(kinds(pending, GOOD_UPGRADING)).not.toContain('total');
    // Non-vacuous: the same entry inside a RELEASED section does move it.
    const shipped = GOOD_CHANGELOG.replace(
      '- **BREAKING — another thing moved.** Do the other edit.',
      '- **BREAKING — another thing moved.** Do the other edit.\n- **BREAKING — a third.** Edit.',
    );
    expect(kinds(shipped, GOOD_UPGRADING)).toContain('total');
  });

  test('the derived total is read out of the fenced grep the page prints', () => {
    expect(parseDerivedTotal(GOOD_UPGRADING)?.claimed).toBe(2);
    expect(parseDerivedTotal('# Upgrading\n\nno fence here\n')).toBeUndefined();
  });
});

// DX ledger #12: the in-flight major's row was skipped on purpose, so its "**N** so far" was
// checked by nobody until the release, and a release is the one moment nobody reads it.
describe('the unreleased summary row', () => {
  const PENDING = GOOD_CHANGELOG.replace(
    '- a pending fix.',
    '- **BREAKING — a third thing moved.** Do the third edit.\n- **BREAKING — a fourth.** Edit.',
  );
  const withRow = (claimed: number): string =>
    GOOD_UPGRADING.replace(
      '| 1.x → 2.0.0 | **2** | the',
      `| 2.x → 3.0.0 | **${claimed}** so far, and **unreleased** | the \`2.x → 3.0.0\` section below. Its entries sit in \`docs/changelog/unreleased.md\` until the tag |\n| 1.x → 2.0.0 | **2** | the`,
    );

  test('is recognised by the unreleased section it names, and is neither a major nor the total', () => {
    const rows = parseMigrationTable(withRow(2));
    expect(rows.map((row) => row.unreleased)).toEqual([true, false, false]);
    expect(rows[0]?.target).toBeUndefined();
    expect(rows[0]?.aggregate).toBe(false);
  });

  test('a count that matches unreleased.md`s own BREAKING entries is silent', () => {
    expect(kinds(PENDING, withRow(2))).toEqual([]);
  });

  test('the real page`s in-flight row is read — the rule is not vacuous on this repo', async () => {
    const changelog = await loadChangelog(repoRoot());
    const upgrading = await Bun.file(`${repoRoot()}/${UPGRADING_PATH}`).text();
    const pending = changelog.find((one) => one.version === 'unreleased');
    const rows = parseMigrationTable(upgrading).filter((row) => row.unreleased);
    // While a major is in flight, its row exists and is compared; between majors, neither.
    expect(rows.length).toBe((pending?.breaking ?? 0) > 0 ? 1 : 0);
  });

  test('a count that does not is a count finding at the row', () => {
    const gaps = check({ changelog: PENDING, upgrading: withRow(1) });
    expect(gaps.map((gap) => gap.kind)).toEqual(['count']);
    expect(gaps[0]?.at).toBe(`${UPGRADING_PATH}:5`);
    expect(gaps[0]?.detail).toContain('docs/changelog/unreleased.md holds');
  });
});

describe('the rules, each proved against the fixture that breaks it', () => {
  test('the good fixture is silent, so every finding below is caused by the mutation', () => {
    expect(kinds(GOOD_CHANGELOG, GOOD_UPGRADING, '2.0.0')).toEqual([]);
  });

  // The failure that shipped twice unnoticed: an auto-generated section above a hand-written one,
  // both `## 5.0.1`, with the migration in the lower half.
  test('two sections naming one version', () => {
    const doubled = GOOD_CHANGELOG.replace(
      '## 1.0.0 - 2026-08-10',
      '## 2.0.0\n\n- generated subject\n\n## 1.0.0 - 2026-08-10',
    );
    expect(kinds(doubled, GOOD_UPGRADING)).toContain('duplicate');
  });

  test('a released section with no body', () => {
    const hollow = GOOD_CHANGELOG.replace(
      '### Changed\n\n- **BREAKING — one thing moved.** Do the edit.\n- **BREAKING — another thing moved.** Do the other edit.\n',
      '',
    );
    expect(kinds(hollow, GOOD_UPGRADING)).toContain('empty');
  });

  test('unreleased.md is empty on purpose and is never reported as hollow', () => {
    expect(kinds(GOOD_CHANGELOG.replace('- a pending fix.\n', ''), GOOD_UPGRADING)).not.toContain(
      'empty',
    );
  });

  // The shape `promoteUnreleased` writes when `unreleased.md` is empty: a section whose body is only
  // the auto-generated `### Commits` block, with no human-written release notes above it. A
  // released section that opens its body with `### Commits` instead of `### Added`/`### Fixed`/...
  // is the release shipping with no notes of its own. `unreleased.md` itself is exempted — the
  // commit block is the only thing that should ever sit there until notes are written.
  test('a released section whose body is only `### Commits`', () => {
    const onlyCommits = GOOD_CHANGELOG.replace('First release.\n', '### Commits');
    expect(kinds(onlyCommits, GOOD_UPGRADING)).toContain('commits-only');
  });

  // The shape `promoteUnreleased` actually writes when `unreleased.md` is empty (`commitBlock`):
  // `### Commits`, a blank line, then the subject bullets. The bare fixture above is also matched by
  // an exact-equality read of the body, so this one is what holds the rule to "starts with".
  test('a released section whose body opens with `### Commits` and its subject bullets', () => {
    const generated = GOOD_CHANGELOG.replace(
      'First release.\n',
      '### Commits\n\n- fix(core): a thing\n',
    );
    expect(kinds(generated, GOOD_UPGRADING)).toContain('commits-only');
  });

  // The stated exemption: in unreleased.md the commit block is the only thing that should ever
  // sit there until the notes are written, so it must not read as a shipped section saying nothing.
  test('the same block in unreleased.md is exempt', () => {
    const pending = GOOD_CHANGELOG.replace('- a pending fix.', '### Commits');
    expect(kinds(pending, GOOD_UPGRADING)).not.toContain('commits-only');
  });

  // 6.0.0 exactly: the migration still pending at the moment the tag was pushed.
  test('a BREAKING entry left in unreleased.md at a tagged commit', () => {
    const stranded = GOOD_CHANGELOG.replace(
      '- a pending fix.',
      '- **BREAKING — the migration.** Do the edit.',
    );
    expect(kinds(stranded, GOOD_UPGRADING, '2.0.0')).toContain('unreleased-breaking');
    // Between releases the same file is correct: that is where a breaking entry is supposed to sit.
    expect(kinds(stranded, GOOD_UPGRADING)).not.toContain('unreleased-breaking');
  });

  // The rule the issue calls out. A whole-file count cannot see this: moving an entry into the
  // wrong section leaves the total at 2 and only the PER-SECTION number moves.
  test('a count read from the whole file instead of from the major own section', () => {
    const misfiled = GOOD_CHANGELOG.replace(
      '- **BREAKING — another thing moved.** Do the other edit.\n',
      '',
    ).replace('First release.', '- **BREAKING — another thing moved.** Do the other edit.');
    expect(kinds(misfiled, GOOD_UPGRADING)).toEqual(['count', 'count']);
    // And the whole-file total is STILL 2, which is exactly why a derived total waved this through:
    // a misplaced entry does not change the number, it only changes which section holds it.
    expect(parseDerivedTotal(GOOD_UPGRADING)?.claimed).toBe(2);
    expect(kinds(misfiled, GOOD_UPGRADING)).not.toContain('total');
  });

  // The 2.0.0 failure, exactly: a row naming a section the page has never carried. The row is
  // present and its count is right, so every other rule in this file passes over it — which is how
  // it survived six releases. Deleting the HEADING alone is the whole mutation.
  test('a row whose section the page does not carry', () => {
    const rowOnly = GOOD_UPGRADING.replace('## 1.x → 2.0.0, entry by entry\n', '');
    expect(kinds(GOOD_CHANGELOG, rowOnly)).toEqual(['missing-section']);
    // Not reported as a missing ROW, and not as a stale count: the row is there and reads 2.
    expect(kinds(GOOD_CHANGELOG, rowOnly)).not.toContain('missing-row');
    expect(kinds(GOOD_CHANGELOG, rowOnly)).not.toContain('count');
  });

  test('a section heading that names the version some other way does not satisfy the rule', () => {
    const renamed = GOOD_UPGRADING.replace(
      '## 1.x → 2.0.0, entry by entry',
      '## Migrating to 2.0.0',
    );
    expect(kinds(GOOD_CHANGELOG, renamed)).toContain('missing-section');
  });

  test('a stale per-major count', () => {
    expect(kinds(GOOD_CHANGELOG, GOOD_UPGRADING.replace('**2** | the', '**3** | the'))).toContain(
      'count',
    );
  });

  test('a stale aggregate row', () => {
    expect(kinds(GOOD_CHANGELOG, GOOD_UPGRADING.replace('**2** | all', '**9** | all'))).toContain(
      'count',
    );
  });

  test('a released major with no row sending the reader anywhere', () => {
    const third = GOOD_CHANGELOG.replace(
      '## 2.0.0 - 2026-08-17',
      '## 3.0.0 - 2026-08-19\n\nA major.\n\n## 2.0.0 - 2026-08-17',
    );
    expect(kinds(third, GOOD_UPGRADING)).toContain('missing-row');
  });

  // One edit per finding. With no row there is no heading either, so the loop reported BOTH — and
  // the two fixes contradict on their first step: write the row, write the section. `missing-section`
  // is the row-present case, and `toEqual` is what holds the pair to one finding.
  test('a major with no row is not also reported as a missing section', () => {
    const third = GOOD_CHANGELOG.replace(
      '## 2.0.0 - 2026-08-17',
      '## 3.0.0 - 2026-08-19\n\nA major.\n\n## 2.0.0 - 2026-08-17',
    );
    expect(kinds(third, GOOD_UPGRADING)).toEqual(['missing-row']);
  });

  test('1.0.0 has nothing to migrate from, so it needs no row', () => {
    expect(kinds(GOOD_CHANGELOG, GOOD_UPGRADING)).not.toContain('missing-row');
  });

  test('the fenced grep promises a number the grep does not print', () => {
    expect(kinds(GOOD_CHANGELOG, GOOD_UPGRADING.replace('# 2 As of', '# 5 As of'))).toContain(
      'total',
    );
  });

  // A rule with no input is a false green, not a pass — the same argument gate-steps.ts makes.
  test('a table that sends the reader to no section at all reports itself', () => {
    expect(kinds(GOOD_CHANGELOG, '# Upgrading\n\nnothing here\n')).toEqual(['unscanned']);
  });
});

describe('findings', () => {
  test('every kind maps to a code, and every fix is runnable as written', () => {
    const gaps = check({
      changelog: GOOD_CHANGELOG.replace(
        '## 1.0.0 - 2026-08-10',
        '## 2.0.0\n\n- generated\n\n## 1.0.0 - 2026-08-10',
      ).replace('- a pending fix.', '- **BREAKING — stranded.** edit'),
      upgrading: GOOD_UPGRADING.replace('**2** | the', '**4** | the'),
      taggedVersion: '2.0.0',
    });
    const findings = gaps.map(changelogFinding);
    expect(findings.map((finding) => finding.code)).toContain('X_DOC_CHANGELOG_SECTION_INVALID');
    expect(findings.map((finding) => finding.code)).toContain(
      'X_DOC_CHANGELOG_UNRELEASED_BREAKING',
    );
    expect(findings.map((finding) => finding.code)).toContain('X_DOC_MIGRATION_COUNT_STALE');
    for (const finding of findings) {
      expect(finding.fix.length).toBeGreaterThan(0);
      expect(finding.fix).not.toContain('<');
      expect(finding.at).toBeDefined();
    }
  });

  // The commits-only branch of the mapping: without it the kind falls through to the count
  // fall-through, whose code and fix speak of a migration count — an edit that writes no notes.
  // The `contains` test above stays green on that fall-through: `duplicate` already supplies the
  // section code there, which is exactly how the hole survived.
  test('the commits-only finding names the section code and the file the notes go into', () => {
    const gap = check({
      changelog: GOOD_CHANGELOG.replace('First release.', '### Commits'),
      upgrading: GOOD_UPGRADING,
    }).find((one) => one.kind === 'commits-only');
    expect(gap).toBeDefined();
    const finding = changelogFinding(gap ?? { kind: 'commits-only', at: '', detail: '' });
    expect(finding.code).toBe('X_DOC_CHANGELOG_SECTION_INVALID');
    expect(finding.fix).toContain('docs/changelog/');
  });

  // `--dry-run` writes nothing, so a fix: whose whole remedy is a --dry-run command hands the
  // reader something that checks the problem and does not solve it. Axiom 4 at the point it is read.
  test('a fix: citing --dry-run also says --dry-run only validates', () => {
    const kinds: readonly ChangelogGapKind[] = [
      'duplicate',
      'empty',
      'no-releases',
      'commits-only',
      'unreleased-breaking',
      'count',
      'unknown-section',
      'missing-row',
      'missing-section',
      'total',
      'unscanned',
    ];
    for (const kind of kinds) {
      const { fix } = changelogFinding({ kind, at: 'CHANGELOG.md:9', detail: 'a detail' });
      if (!fix.includes('--dry-run')) continue;
      expect(fix).toContain('validates');
    }
    expect(
      changelogFinding({ kind: 'unreleased-breaking', at: 'CHANGELOG.md:9', detail: 'd' }).fix,
    ).toContain('docs/changelog/');
  });

  // Axiom 4, on the one line the reader acts on. `missing-row` fires when NO row exists, so
  // "set that count" names an edit that has no subject — there is no count on the page to set.
  test('the missing-row fix says to add the row, because there is no count to set', () => {
    const third = GOOD_CHANGELOG.replace(
      '## 2.0.0 - 2026-08-17',
      '## 3.0.0 - 2026-08-19\n\nA major.\n\n## 2.0.0 - 2026-08-17',
    );
    const gap = check({ changelog: third, upgrading: GOOD_UPGRADING }).find(
      (one) => one.kind === 'missing-row',
    );
    expect(gap).toBeDefined();
    const finding = changelogFinding(gap ?? { kind: 'missing-row', at: '', detail: '' });
    expect(finding.code).toBe('X_DOC_MIGRATION_COUNT_STALE');
    expect(finding.fix).toContain(UPGRADING_PATH);
    expect(finding.fix).toStartWith("grep -n 'section](#' wiki/Upgrading.md");
    expect(finding.fix).toContain('add a row');
    expect(finding.fix).not.toContain('set that count');
  });

  // The same defect one row along: the row exists and points at a section that does not, so the
  // count it claims cannot be read from anywhere. The edit is to the row or to CHANGELOG.md.
  test('a row naming a section docs/changelog/ does not have is not told to set a count', () => {
    const finding = check({
      changelog: GOOD_CHANGELOG,
      upgrading: GOOD_UPGRADING.replace('the `2.0.0` section', 'the `9.9.9` section'),
    })
      .map(changelogFinding)
      .find((one) => one.cause.includes('has no file for'));
    expect(finding).toBeDefined();
    expect(finding?.fix).not.toContain('set that count');
    expect(finding?.fix).toContain('docs/changelog/');
  });

  test('the unscanned kind names the file to edit, not the file it read', () => {
    const gap = check({ changelog: GOOD_CHANGELOG, upgrading: '# Upgrading\n' })[0];
    expect(gap).toBeDefined();
    expect(changelogFinding(gap ?? { kind: 'unscanned', at: '', detail: '' }).code).toBe(
      'X_DOC_MIGRATION_UNSCANNED',
    );
  });
});

// The point of the whole file: these two are what ships, and they have to be clean under the same
// rules the fixtures above are graded by.
describe('the committed changelog and wiki/Upgrading.md', () => {
  test('pass every rule, at whatever commit this is', async () => {
    const root = repoRoot();
    const changelog = await loadChangelog(root);
    const upgrading = await Bun.file(`${root}/wiki/Upgrading.md`).text();
    // The real tag, never a literal. Hardcoding one asserts the tree must be RELEASABLE at every
    // commit, which forbids the ordinary state of development: a `BREAKING —` entry accumulating
    // in unreleased.md between releases. That is the entry's correct home until a release
    // promotes it, and a rule that refuses it would push every breaking change out the day it
    // landed — the opposite of what promotion is for.
    expect(
      checkChangelog({ changelog, upgrading, taggedVersion: await taggedVersion(root) }),
    ).toEqual([]);
  });

  // `checkChangelog` is the COUNT rule only. The gate runs `changelogFindings` — count, pairing,
  // the Entry-by-entry intro's package ranges, claims, the stability rules — and this file is the
  // one a slice is told to keep green. Asserting the count rule alone let Upgrading rows #29–#31
  // land outside the intro's ranges with this file green (plan 101, wave C): the red surfaced only
  // at the gate. The file an author runs now asks what the gate asks.
  // Every rule above passes on an empty list, so a loader that reads the wrong place is green over
  // nothing. These two are what make reading zero sections a failure rather than a clean bill.
  test('read every release, not none: the rules are not vacuous on this repo', async () => {
    const changelog = await loadChangelog(repoRoot());
    expect(changelog[0]?.version).toBe('unreleased');
    expect(changelog.filter((one) => one.released).length).toBeGreaterThan(100);
    expect(changelog.filter((one) => one.breaking > 0).length).toBeGreaterThan(10);
    // The page's fenced grep over docs/changelog/ is found, so the total is compared at all.
    const upgrading = await Bun.file(`${repoRoot()}/${UPGRADING_PATH}`).text();
    expect(parseDerivedTotal(upgrading)?.claimed).toBeGreaterThan(0);
  });

  test('a changelog with no released section is refused, never read as clean', () => {
    const gaps = check({
      changelog: '# Unreleased\n',
      upgrading: GOOD_UPGRADING,
    });
    expect(gaps.map((gap) => gap.kind)).toContain('no-releases');
    const finding = changelogFinding(
      gaps.find((gap) => gap.kind === 'no-releases') ?? expect.unreachable(),
    );
    expect(finding.code).toBe('X_DOC_CHANGELOG_SECTION_INVALID');
  });

  test('pass the whole rule set the gate runs, not just the count rule', async () => {
    expect(await changelogFindings(repoRoot())).toEqual([]);
  });

  test('the same files WOULD be refused if this commit were tagged with breaking entries stranded', async () => {
    const root = repoRoot();
    const changelog = await loadChangelog(root);
    const upgrading = await Bun.file(`${root}/wiki/Upgrading.md`).text();
    const stranded = changelog.find((section) => !section.released)?.breaking ?? 0;
    const gaps = checkChangelog({ changelog, upgrading, taggedVersion: '99.0.0' });
    // Non-vacuous in both directions: when unreleased.md holds a breaking entry the tagged reading
    // must refuse it, and when it holds none the tagged reading must be as clean as the untagged
    // one. Either way this test reads the real file, so it cannot pass by describing a fixture.
    if (stranded > 0) expect(gaps.map((gap) => gap.kind)).toContain('unreleased-breaking');
    else expect(gaps).toEqual([]);
  });

  // The body a section opens with is the body the rule reads. `parseChangelog` now exposes it, so a
  // regression in either the field or the rule shows up here. The first assertion is what the rule
  // catches; the second pins the surface `body` exposes so a future fix cannot accidentally let a
  // bare auto-generated block through by reading the field as something other than the trimmed body.
  test('no released section reads as the auto-generated `### Commits` block alone', async () => {
    const root = repoRoot();
    const changelog = await loadChangelog(root);
    const upgrading = await Bun.file(`${root}/wiki/Upgrading.md`).text();
    const gaps = checkChangelog({ changelog, upgrading, taggedVersion: await taggedVersion(root) });
    expect(gaps.map((gap) => gap.kind)).not.toContain('commits-only');
    expect(changelog.filter((section) => section.body === '### Commits')).toEqual([]);
  });
});
