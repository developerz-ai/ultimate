// `changelogFindings` over one tree that breaks several rules at once: each rule has its own tests,
// and this holds that the set the gate runs calls it, on the notes where they now live.

import { expect, test } from 'bun:test';
import { tempTree } from '../packages/testing/src/temp-tree';
import { changelogFindings, UPGRADING_PATH } from './changelog-check';
import { WORKAROUND_UNTABLED } from './changelog-check-workarounds';

const NOTES = 'docs/changelog/unreleased.md';
const OWN = 'docs/changelog/unreleased/8-mine.md';
const STRAY = '.changes/7-old-branch.md';
const UPGRADING =
  '# Upgrading\n\n## 1.x → 2.0.0, entry by entry — **unreleased**\n\n### Entry by entry\n\n| # | Surface |\n|---|---|\n| 1 | x |\n';

test('a note in the wrong place or shape, and each rule over the pending notes, is refused', async () => {
  await using tree = tempTree('changelog-wiring-');
  const write = (path: string, text: string) => Bun.write(`${tree.path}/${path}`, text);
  await write(UPGRADING_PATH, UPGRADING);
  await write('CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n\n- in the index\n');
  await write(
    NOTES,
    '# Unreleased\n\n### Fixes\n\n- retires the workaround `no-such-row`\n\n### Changed\n\n- **BREAKING — x moved.** Edit.\n',
  );
  await write(OWN, '### Fixed\n\n- retires the workaround `nor-this-one`\nloose\n');
  await write(STRAY, '### Fixed\n\n- from an old branch\n');
  await write('docs/changelog/1.0.0.md', '## 1.0.0 - 2026-11-10\n\n### Fixed\n\n- shipped\n');
  const findings = await changelogFindings(tree.path);
  const said = findings.map((one) => `${one.code} ${one.at}`);
  // Where a note is, and what shape it has.
  expect(said).toContain('X_DOC_CHANGELOG_SECTION_INVALID CHANGELOG.md:3');
  expect(said).toContain(`X_DOC_CHANGELOG_SECTION_INVALID ${NOTES}:3`);
  expect(said).toContain(`X_DOC_CHANGELOG_SECTION_INVALID ${OWN}:4`);
  expect(said).toContain(`X_DOC_CHANGELOG_SECTION_INVALID ${STRAY}`);
  const fix = findings.find((one) => one.at === STRAY)?.fix ?? '';
  expect(fix).toStartWith('git mv .changes/*.md docs/changelog/unreleased/');
  // The rules that read it: the workaround row, the pairing, and the guard refresh (no tag here).
  expect(said).toContain(`${WORKAROUND_UNTABLED} ${NOTES}:5`);
  expect(said).toContain(`${WORKAROUND_UNTABLED} ${OWN}:3`);
  expect(said).toContain(`X_DOC_MIGRATION_UNPAIRED ${NOTES}:9`);
  expect(findings.map((one) => one.code)).toContain('X_RELEASE_TAG_UNREACHABLE');
});
