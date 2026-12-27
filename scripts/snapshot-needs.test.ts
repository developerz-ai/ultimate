// Single responsibility: the release a migration's sidecar says it needs is the first one that reads
// the form. Committed files carry that text for good, and only the release decides its own number: the
// note of the change moves from `unreleased.md` into the file of the version that ships it, so that
// file is what the text is held against. Red on the release's own pull request when the two differ.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { SNAPSHOT_NEEDS } from '@ultimat3/db';
import {
  type ChangelogRead,
  fileVersion,
  newestFirst,
  readChangelogFiles,
  versionFile,
} from './lib/changelog-store';
import { REPO_SCAN_TIMEOUT_MS, repoRoot, run } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

/** The change's note, by the issue it closes: its words may still be edited. */
const NOTE = '(#1937)';
const NEEDS = /^@ultimat3\/db >=(\d+\.\d+\.\d+)$/;

type Notes = Pick<ChangelogRead, 'unreleased' | 'files'>;

/** What is wrong with `needs` over these notes, or `undefined`. */
function wrongNeeds(needs: string, { unreleased, files }: Notes): string | undefined {
  const named = NEEDS.exec(needs)?.[1];
  if (named === undefined) return `"${needs}" names no release`;
  const oldestFirst = [...files].sort((a, b) => newestFirst(b.path, a.path));
  const shipped = oldestFirst.find((file) => file.text.includes(NOTE));
  if (shipped !== undefined) {
    const release = fileVersion(shipped.path)?.join('.');
    return release === named ? undefined : `${release} shipped the form, and it says ${named}`;
  }
  if (!unreleased.includes(NOTE)) return `no changelog file holds the note ${NOTE}`;
  const newest = oldestFirst.at(-1)?.path;
  return newest === undefined || newestFirst(versionFile(named), newest) < 0
    ? undefined
    : `the form is still pending, and ${named} is not after ${newest}`;
}

describe('the release a sidecar needs', () => {
  test('is the one that ships the form, or a later one than any released', async () => {
    // Red on a release: write its number into `SNAPSHOT_NEEDS` and the places the next test lists.
    expect(wrongNeeds(SNAPSHOT_NEEDS, await readChangelogFiles(repoRoot()))).toBeUndefined();
  });

  test('is the same everywhere the repository writes it', async () => {
    const found = await run(['git', 'grep', '-hoE', '"needs": "@ultimat3/db >=[0-9.]+"'], {
      cwd: repoRoot(),
    });
    expect(new Set(found.output.trim().split('\n'))).toEqual(
      new Set([`"needs": "${SNAPSHOT_NEEDS}"`]),
    );
  });

  test('is wrong when the form ships under another number, before or after', () => {
    const notes = (path: string, text = `- a note ${NOTE}.`): Notes => ({
      unreleased: '# Unreleased\n',
      files: [
        { path: versionFile('33.2.0'), text: '- an older note' },
        { path, text },
      ],
    });
    const needs = '@ultimat3/db >=33.3.0';
    expect(wrongNeeds(needs, notes('docs/changelog/33.3.0.md'))).toBeUndefined();
    expect(wrongNeeds(needs, notes('docs/changelog/33.2.1.md'))).toContain('33.2.1 shipped');
    expect(wrongNeeds(needs, notes('docs/changelog/34.0.0.md'))).toContain('34.0.0 shipped');
    // The first that ships it decides: a later note may name the same issue.
    const later = { path: versionFile('33.10.0'), text: `- a fix of it ${NOTE}.` };
    const both = notes('docs/changelog/33.3.0.md');
    expect(wrongNeeds(needs, { ...both, files: [later, ...both.files] })).toBeUndefined();
    expect(wrongNeeds('@ultimat3/db >=33.10.0', { ...both, files: [later, ...both.files] })).toBe(
      '33.3.0 shipped the form, and it says 33.10.0',
    );
  });

  test('is wrong when the number went out without the form', () => {
    const pending: Notes = {
      unreleased: `# Unreleased\n\n- a note ${NOTE}.\n`,
      files: [{ path: versionFile('33.3.0'), text: '- something else' }],
    };
    expect(wrongNeeds('@ultimat3/db >=33.4.0', pending)).toBeUndefined();
    expect(wrongNeeds('@ultimat3/db >=33.3.0', pending)).toContain('is not after');
    expect(wrongNeeds('@ultimat3/db >=33.4.0', { unreleased: '', files: [] })).toContain(
      'holds the note',
    );
  });
});
