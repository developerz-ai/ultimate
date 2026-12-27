// One file per change: which entries of the folder are notes, what is refused because a release would
// lose it, and that every note reaches the one pending section with the place each line stands.

import { afterAll, describe, expect, test } from 'bun:test';
import { symlinkSync } from 'node:fs'; // why: Bun makes no symbolic link.
import { tempTrees } from '../../packages/testing/src/temp-tree';
import { isNote, noteFindings, pendingPaths, readNotes } from './changelog-notes';
import { breakingBySection } from './changelog-pairing';
import { pendingBody } from './changelog-pending';
import { assembleChangelog, loadChangelog, versionFile } from './changelog-store';

const DIR = 'docs/changelog/unreleased';
const SHARED = 'docs/changelog/unreleased.md';
const note = (name: string, text: string) => ({ path: `${DIR}/${name}`, text });
const FIXED = '### Fixed\n\n- a form lands.\n';

const trees = tempTrees();
afterAll(() => trees.dispose());

/** A tree that holds `files`, by path. */
async function tree(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = trees.make('changelog-notes-');
  for (const [path, text] of Object.entries(files)) await Bun.write(`${dir}/${path}`, text);
  return dir;
}

describe('readNotes', () => {
  test('a note is a .md file right in the folder', () => {
    expect(isNote(`${DIR}/form-leaves-the-site.md`)).toBe(true);
    for (const path of [SHARED, `${DIR}/a/b.md`, `${DIR}/.hidden.md`, `${DIR}/a.txt`, 'a.md']) {
      expect(isNote(path)).toBe(false);
    }
  });

  test('no folder, or its README alone, is no note: what a release leaves', async () => {
    const none = { notes: [], strays: [] };
    expect(await readNotes(await tree({ [SHARED]: '# Unreleased\n' }))).toEqual(none);
    expect(await readNotes(await tree({ [`${DIR}/README.md`]: '# Notes\n' }))).toEqual(none);
  });

  test('in the order of their names, numbers by value', async () => {
    const dir = await tree({ [`${DIR}/1971-b.md`]: FIXED, [`${DIR}/99-a.md`]: FIXED });
    const { notes } = await readNotes(dir);
    expect(notes.map((one) => one.path)).toEqual([`${DIR}/99-a.md`, `${DIR}/1971-b.md`]);
  });

  test('what a file browser or an editor left is no stray: git shows neither', async () => {
    const dir = await tree({
      [`${DIR}/a.md`]: FIXED,
      [`${DIR}/.DS_Store`]: 'x',
      [`${DIR}/.a.md.swp`]: 'x',
      [`${DIR}/.a.md`]: FIXED,
    });
    const read = await readNotes(dir);
    expect(read.notes.map((one) => one.path)).toEqual([`${DIR}/a.md`]);
    expect(read.strays).toEqual([`${DIR}/.a.md`]);
  });

  test('what is no note is named, never skipped, and a link is not followed', async () => {
    const dir = await tree({
      [`${DIR}/a.txt`]: FIXED,
      [`${DIR}/deep/b.md`]: FIXED,
      'elsewhere.md': '### Fixed\n\n- private.\n',
    });
    symlinkSync(`${dir}/elsewhere.md`, `${dir}/${DIR}/link.md`);
    const read = await readNotes(dir);
    expect(read.notes).toEqual([]);
    expect(read.strays).toEqual([`${DIR}/a.txt`, `${DIR}/deep`, `${DIR}/link.md`]);
    expect(noteFindings(read).map((one) => one.at)).toEqual([...read.strays]);
    expect(JSON.stringify(noteFindings(read))).not.toContain('private');
  });
});

describe('noteFindings', () => {
  const at = (text: string) =>
    noteFindings({ notes: [note('a.md', text)], strays: [] }).map((one) => [one.code, one.at]);
  const REFUSED = 'X_DOC_CHANGELOG_SECTION_INVALID';

  test('one heading or several, each with its bullets, is a note', () => {
    expect(at(FIXED)).toEqual([]);
    expect(at(`${FIXED}\n### Changed\n\n- more\n  of it.\n`)).toEqual([]);
  });

  test('each line a release would misfile is named with its place', () => {
    expect(at('- no heading.\n')).toEqual([[REFUSED, `${DIR}/a.md:1`]]);
    expect(at('### Fixes\n\n- a typo.\n')).toEqual([[REFUSED, `${DIR}/a.md:1`]]);
    expect(at('### Fixed\n\n- one.\nloose text\n')).toEqual([[REFUSED, `${DIR}/a.md:4`]]);
    expect(at('### Fixed\n')).toEqual([[REFUSED, `${DIR}/a.md:1`]]);
    expect(at('\n')).toEqual([[REFUSED, `${DIR}/a.md`]]);
  });

  test('a link by a path is named: the release moves the note out of the folder it is read from', () => {
    const wiki = 'https://github.com/developerz-ai/ultimate/wiki/Upgrading';
    const lines = [
      '### Fixed',
      '',
      `- whole ([a](${wiki})), with a title ([a](${wiki} "Guide")), in brackets ([a](<${wiki}>)).`,
      '- in code: `[label](path)`, `handlers[name](request)`; [on the page](#fixed).',
      '- by a path ([b](../../../wiki/Money.md)).',
      '- with a title ([c](../../../wiki/Time.md "Guide")).',
      '- in brackets ([d](<../../../wiki/Mail.md>)), after a blank ([e]( ../../../wiki/Jobs.md)).',
      '- over two',
      '  lines ([f',
      '  g](../../../wiki/Cache.md)).',
    ];
    const read = (name: string) =>
      noteFindings({ notes: [note(name, lines.join('\n'))], strays: [] });
    expect(read('a.md').map(({ at }) => at)).toEqual(
      [5, 6, 7, 7, 10].map((line) => `${DIR}/a.md:${line}`),
    );
    expect(read('a.md')[0]?.fix).toStartWith(`grep -n -- '](' ${DIR}/a.md   #`);
    // The line is pasted into a shell, and a file's name is whatever somebody called it.
    expect(read('a;reboot.md')[0]?.fix).toStartWith("grep -n -- '](' <note>   #");
  });

  test('a recorded exception belongs to the release, not to one change', () => {
    expect(at(`> **Security exception:** GHSA-x\n\n${FIXED}`)).toEqual([
      [REFUSED, `${DIR}/a.md:1`],
    ]);
  });
});

describe('the pending section', () => {
  const shared = '# Unreleased\n\n### Fixed\n\n- in the shared file.\n';
  const release = (body: string) => ({
    path: versionFile('1.0.0'),
    text: `## 1.0.0 - 2026-11-10\n\n${body}`,
  });

  test('holds the shared file and every note, each kind once', () => {
    const [pending] = assembleChangelog(
      shared,
      [],
      [
        note('a.md', '### Added\n\n- new.\n\n### Fixed\n\n- from a.\n'),
        note('b.md', '### Fixed\n\n- from b.\n'),
      ],
    );
    expect(pendingBody(pending?.lines ?? [])).toBe(
      '### Added\n\n- new.\n\n### Fixed\n\n- in the shared file.\n- from a.\n- from b.',
    );
    expect(pending?.filled).toBe(true);
  });

  test('stands on the notes alone', () => {
    const [pending] = assembleChangelog('# Unreleased\n', [], [note('a.md', FIXED)]);
    expect(pendingBody(pending?.lines ?? [])).toBe('### Fixed\n\n- a form lands.');
  });

  test('a break in a note is counted, and found where it stands', () => {
    const changelog = assembleChangelog(
      '# Unreleased\n\n### Changed\n\n- **BREAKING — (#1) one.**\n',
      [],
      [note('a.md', FIXED), note('b.md', '### Changed\n\n- **BREAKING — (#2) two.**\n')],
    );
    expect(changelog[0]?.breaking).toBe(2);
    expect(breakingBySection(changelog).get('unreleased')).toEqual([
      { file: SHARED, line: 5, key: 1 },
      { file: `${DIR}/b.md`, line: 3, key: 2 },
    ]);
  });

  test('a note a release already holds is shipped, not pending', () => {
    const [pending] = assembleChangelog(
      '# Unreleased\n',
      [release('### Fixed\n\n- a form lands.\n')],
      [note('a.md', FIXED)],
    );
    expect(pending?.filled).toBe(false);
  });

  test('names each file that holds a note, and none a release has emptied', () => {
    const notes = [note('a.md', FIXED), note('b.md', '### Fixed\n\n- from b.\n')];
    expect(pendingPaths(assembleChangelog(shared, [], notes))).toEqual([
      SHARED,
      `${DIR}/a.md`,
      `${DIR}/b.md`,
    ]);
    expect(
      pendingPaths(assembleChangelog('# Unreleased\n', [release('- a form lands.\n')], notes)),
    ).toEqual([`${DIR}/b.md`]);
    expect(pendingPaths(assembleChangelog('# Unreleased\n', []))).toEqual([]);
  });

  test('is read from disk by every rule', async () => {
    const dir = await tree({ [SHARED]: shared, [`${DIR}/a.md`]: FIXED });
    expect((await loadChangelog(dir))[0]?.body).toContain('- a form lands.');
  });
});
