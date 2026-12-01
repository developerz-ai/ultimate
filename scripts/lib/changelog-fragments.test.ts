// `.changes/` fragments: one file per change, folded into `[Unreleased]` as the block it would have
// been, so two pull requests that each add a note never touch one line (#1484).

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no symlink API.
import { chmodSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { TEMP_TREE_GIT_ENV, tempTrees } from '../../packages/testing/src/temp-tree';
import { rewrittenIndex } from '../changelog-index';
import {
  blobId,
  type Fragment,
  foldFragments,
  fragmentFindings,
  fragmentRefusals,
  isFragment,
  parseFragment,
  readFragments,
  removeFragments,
} from './changelog-fragments';
import { readChangelogFiles } from './changelog-store';
import { run } from './run';

const INDEX = (body: string) =>
  `# Changelog\n\nPreamble.\n\n## [Unreleased]\n\n${body}\n\n## Releases\n\n| Version |\n`;

const fragment = (name: string, text: string): Fragment => ({ path: `.changes/${name}`, text });

const trees = tempTrees();
afterAll(() => trees.dispose());

describe('parseFragment', () => {
  test('one heading and its bullets is a fragment', () => {
    expect(parseFragment(fragment('1-a.md', '### Fixed\n\n- a\n  wrapped\n- b\n'))).toEqual({
      type: 'Fixed',
      body: '- a\n  wrapped\n- b',
    });
  });

  test.each([
    ['- no heading\n', 'first line', 1],
    ['### Fixes\n\n- a typo in the type\n', 'first line', 1],
    ['### Fixed\n\nprose, no bullet\n', 'neither a `- ` bullet', 3],
    ['### Fixed\n\n', 'no `- ` bullet', 1],
    ['### Fixed\n\nprose first\n\n- then a bullet\n', 'neither a `- ` bullet', 3],
    ['### Fixed\n\n- a\n\nan unindented paragraph\n', 'neither a `- ` bullet', 5],
    ['### Fixed\n\n- a\n\n### Added\n\n- b\n', 'second heading', 5],
    ['### Fixed\n\n- a\n\n## 1.0.0\n', 'second heading', 5],
    ['### Fixed\n\n- a\n\n# Another title\n', 'second heading', 5],
  ])('%j is refused (%s), at the line that says so', (text, problem, line) => {
    const one = parseFragment(fragment('1-a.md', text));
    expect('problem' in one && one.problem).toContain(problem);
    const [finding] = fragmentFindings([fragment('1-a.md', text)]);
    expect(finding?.code).toBe('X_CHANGELOG_FRAGMENT_INVALID');
    expect(finding?.at).toBe(`.changes/1-a.md:${String(line)}`);
  });

  test('a link is refused unread', () => {
    const [finding] = fragmentFindings([
      {
        path: '.changes',
        text: '',
        unreadable: 'it is a symbolic link, which the release would read and delete through',
      },
    ]);
    expect(finding?.cause).toContain('symbolic link');
  });

  test('only a markdown file directly under .changes/ is a fragment', () => {
    expect(isFragment('.changes/1484-x.md')).toBe(true);
    expect(isFragment('.changes/a/b.md')).toBe(false);
    expect(isFragment('.changes/README.txt')).toBe(false);
    expect(isFragment('docs/.changes/x.md')).toBe(false);
    // The disk read globs no dotfile, so neither is one a fragment that answers the entry rule.
    expect(isFragment('.changes/.draft.md')).toBe(false);
  });
});

describe('foldFragments', () => {
  test('no fragment is the index byte for byte', () => {
    const index = INDEX('### Fixed\n\n- kept   as written');
    expect(foldFragments(index, [])).toBe(index);
    expect(foldFragments(index, [fragment('1.md', 'not one')])).toBe(index);
  });

  test('each under its heading, after what the section held, headings in their order', () => {
    const folded = foldFragments(INDEX('### Fixed\n\n- held'), [
      fragment('20-b.md', '### Fixed\n\n- second fix\n'),
      fragment('3-a.md', '### Fixed\n\n- first fix\n'),
      fragment('9-c.md', '### Added\n\n- an addition\n'),
    ]);
    expect(folded).toBe(
      INDEX('### Added\n\n- an addition\n\n### Fixed\n\n- held\n- first fix\n- second fix'),
    );
  });

  test('the placeholder goes once a fragment is in; prose and other headings stay', () => {
    expect(
      foldFragments(INDEX('Nothing yet.'), [fragment('1.md', '### Changed\n\n- a change\n')]),
    ).toBe(INDEX('### Changed\n\n- a change'));
    expect(
      foldFragments(INDEX('Intro line.\n\n### Known\n\n- a gap'), [
        fragment('1.md', '### Fixed\n\n- a fix\n'),
      ]),
    ).toBe(INDEX('Intro line.\n\n### Fixed\n\n- a fix\n\n### Known\n\n- a gap'));
  });

  test('an index with no [Unreleased] is left alone', () => {
    expect(foldFragments('# Changelog\n', [fragment('1.md', '### Fixed\n\n- a\n')])).toBe(
      '# Changelog\n',
    );
  });
});

describe('on disk', () => {
  test('the store folds what .changes/ holds, and the release removes it', async () => {
    const tree = { path: trees.make('changelog-fragments-') };
    await Bun.write(`${tree.path}/CHANGELOG.md`, INDEX('Nothing yet.'));
    await Bun.write(`${tree.path}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    const read = await readChangelogFiles(tree.path);
    expect(read.raw).toBe(INDEX('Nothing yet.'));
    expect(read.index).toBe(INDEX('### Fixed\n\n- a fix'));
    expect(read.fragments.map((one) => one.path)).toEqual(['.changes/1-a.md']);
    await removeFragments(tree.path, read.fragments);
    expect(await readFragments(tree.path)).toEqual([]);
  });

  test('changelog-index --write starts from the file as written: a fragment is never copied in', async () => {
    const tree = { path: trees.make('changelog-fragments-index-') };
    // A released section still in the index: the writer moves it and rebuilds the table.
    await Bun.write(
      `${tree.path}/CHANGELOG.md`,
      `${INDEX('Nothing yet.')}\n## 1.0.0 - 2026-01-01\n\n- first\n`,
    );
    await Bun.write(`${tree.path}/.changes/1-a.md`, '### Fixed\n\n- a pending fix\n');
    const read = await readChangelogFiles(tree.path);
    const written = rewrittenIndex(read);
    expect(written.moved.map((file) => file.path)).toEqual(['docs/changelog/1.0.0.md']);
    expect(written.index).not.toContain('a pending fix');
    await Bun.write(`${tree.path}/CHANGELOG.md`, written.index);
    const again = (await readChangelogFiles(tree.path)).index;
    expect(again.split('a pending fix')).toHaveLength(2);
  });

  test('a symbolic link, at .changes/ or at a file, is never read through or deleted', async () => {
    const outside = trees.make('changelog-fragments-outside-');
    await Bun.write(`${outside}/victim.md`, '### Fixed\n\n- not ours\n');
    const linkedDir = trees.make('changelog-fragments-linkdir-');
    symlinkSync(outside, `${linkedDir}/.changes`);
    const dirRead = await readFragments(linkedDir);
    expect(dirRead).toEqual([
      {
        path: '.changes',
        text: '',
        unreadable: 'it is a symbolic link, which the release would read and delete through',
      },
    ]);
    const linkedFile = trees.make('changelog-fragments-linkfile-');
    mkdirSync(`${linkedFile}/.changes`);
    symlinkSync(`${outside}/victim.md`, `${linkedFile}/.changes/1-a.md`);
    const fileRead = await readFragments(linkedFile);
    expect(fileRead).toEqual([
      {
        path: '.changes/1-a.md',
        text: '',
        unreadable: 'it is a symbolic link, which the release would read and delete through',
      },
    ]);
    await removeFragments(linkedFile, fileRead);
    expect(await Bun.file(`${outside}/victim.md`).exists()).toBe(true);
    expect(fragmentFindings(fileRead).map((one) => one.code)).toEqual([
      'X_CHANGELOG_FRAGMENT_INVALID',
    ]);
  });

  test('.changes/ as a file, or a note that is a directory, is refused and never aborts the read', async () => {
    const asFile = trees.make('changelog-fragments-asfile-');
    await Bun.write(`${asFile}/.changes`, 'not a directory');
    expect(fragmentFindings(await readFragments(asFile)).map((one) => one.cause)).toEqual([
      expect.stringContaining('it is not a regular directory'),
    ]);
    const nested = trees.make('changelog-fragments-nested-');
    await Bun.write(`${nested}/.changes/notes.md/README.md`, '### Fixed\n\n- inside\n');
    await Bun.write(`${nested}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    const read = await readFragments(nested);
    expect(read.map((one) => [one.path, one.unreadable ?? 'read'])).toEqual([
      ['.changes/1-a.md', 'read'],
      ['.changes/notes.md', 'it is not a regular file'],
    ]);
  });

  test('a fragment edited while the release ran is kept and named, the rest removed', async () => {
    const root = trees.make('changelog-fragments-edited-');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    await Bun.write(`${root}/.changes/2-b.md`, '### Fixed\n\n- b fix\n');
    const read = await readFragments(root);
    await Bun.write(`${root}/.changes/2-b.md`, '### Fixed\n\n- b fix, edited\n');
    const kept = await removeFragments(root, read);
    expect(kept.map((one) => one.at)).toEqual(['.changes/2-b.md']);
    expect(await Bun.file(`${root}/.changes/1-a.md`).exists()).toBe(false);
    expect(await Bun.file(`${root}/.changes/2-b.md`).text()).toContain('edited');
  });

  test('.changes/ swapped for a link after the read: nothing is removed through it', async () => {
    const root = trees.make('changelog-fragments-swapped-');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    const read = await readFragments(root);
    const outside = trees.make('changelog-fragments-target-');
    await Bun.write(`${outside}/1-a.md`, '### Fixed\n\n- a fix\n');
    rmSync(`${root}/.changes`, { recursive: true });
    symlinkSync(outside, `${root}/.changes`);
    expect((await removeFragments(root, read)).map((one) => one.at)).toEqual(['.changes']);
    expect(await Bun.file(`${outside}/1-a.md`).exists()).toBe(true);
  });

  /** `ls-files -z -s` as git prints it, for fragments committed with exactly `text`. */
  const indexedAs = (entries: readonly (readonly [string, string])[]): string =>
    entries.map(([path, text]) => `100644 ${blobId(text)} 0\t${path}\0`).join('');

  test('a release refuses a fragment git does not track, and asks git nothing over none', async () => {
    const root = trees.make('changelog-fragments-tracked-');
    mkdirSync(`${root}/.changes`);
    const asked: string[] = [];
    const tracked = '### Fixed\n\n- tracked\n';
    const accented = '### Fixed\n\n- tracked, non-ASCII\n';
    const git = async (command: readonly string[]) => {
      asked.push(command.join(' '));
      return {
        ok: true,
        output: indexedAs([
          ['.changes/1-tracked.md', tracked],
          ['.changes/2-café.md', accented],
        ]),
      };
    };
    expect(await fragmentRefusals(root, [], git)).toEqual([]);
    expect(asked).toEqual([]);
    const refused = await fragmentRefusals(
      root,
      [
        fragment('1-tracked.md', tracked),
        // Git's line output would quote this name; the NUL-delimited listing names it as written.
        fragment('2-café.md', accented),
        fragment('2-ignored.md', '### Fixed\n\n- only on this machine\n'),
      ],
      git,
    );
    expect(refused.map((one) => one.at)).toEqual(['.changes/2-ignored.md']);
    expect(asked).toEqual(['git ls-files -z -s -- .changes']);
    expect(refused[0]?.cause).toContain('not tracked by git');
  });

  test('a tracked fragment whose bytes are not its committed blob is refused (assume-unchanged)', async () => {
    const root = trees.make('changelog-fragments-blob-');
    mkdirSync(`${root}/.changes`);
    const git = async () => ({
      ok: true,
      output: indexedAs([['.changes/1-a.md', '### Fixed\n\n- as committed\n']]),
    });
    const refused = await fragmentRefusals(
      root,
      [fragment('1-a.md', '### Fixed\n\n- edited locally, hidden from status\n')],
      git,
    );
    expect(refused.map((one) => one.cause)).toEqual([
      expect.stringContaining('is not the blob git holds'),
    ]);
  });

  test("blobId is git's own id for the bytes", async () => {
    const dir = trees.make('changelog-fragments-hash-');
    const text = '### Fixed\n\n- café, über\n';
    await Bun.write(`${dir}/a.md`, text);
    const hashed = await run(['git', 'hash-object', `${dir}/a.md`], { cwd: dir });
    expect(hashed.output.trim()).toBe(blobId(text));
  });

  // Root reads past a mode, and Windows has no POSIX modes: chmod there sets only read-only.
  test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'a .changes/ this user cannot write, or a note it cannot read, is a finding and never a throw',
    async () => {
      const root = trees.make('changelog-fragments-perm-');
      await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
      await Bun.write(`${root}/.changes/2-b.md`, '### Fixed\n\n- b fix\n');
      chmodSync(`${root}/.changes/2-b.md`, 0o000);
      const read = await readFragments(root);
      expect(read.map((one) => one.unreadable ?? 'read')).toEqual([
        'read',
        'it cannot be read (EACCES)',
      ]);
      chmodSync(`${root}/.changes`, 0o500);
      try {
        const git = async () => ({
          ok: true,
          output: indexedAs([['.changes/1-a.md', '### Fixed\n\n- a fix\n']]),
        });
        const refused = await fragmentRefusals(root, read.slice(0, 1), git);
        expect(refused.map((one) => one.cause)).toEqual([expect.stringContaining('not writable')]);
      } finally {
        chmodSync(`${root}/.changes`, 0o700);
        chmodSync(`${root}/.changes/2-b.md`, 0o600);
      }
    },
  );

  // The acceptance: two branches that each add a note merge with no conflict, and both notes fold.
  test('two branches that each add a note merge cleanly, and both reach [Unreleased]', async () => {
    const tree = { path: trees.make('changelog-fragments-git-') };
    const git = async (...args: string[]): Promise<string> => {
      const out = await run(
        ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args],
        {
          cwd: tree.path,
          env: TEMP_TREE_GIT_ENV,
        },
      );
      expect({ args, ok: out.ok }).toEqual({ args, ok: true });
      return out.output;
    };
    await git('init', '--quiet', '-b', 'main');
    await Bun.write(`${tree.path}/CHANGELOG.md`, INDEX('Nothing yet.'));
    await git('add', '-A');
    await git('commit', '--quiet', '-m', 'base');
    for (const [branch, name, line] of [
      ['left', '10-left.md', '- left fix'],
      ['right', '11-right.md', '- right fix'],
    ] as const) {
      await git('checkout', '--quiet', '-b', branch, 'main');
      await Bun.write(`${tree.path}/.changes/${name}`, `### Fixed\n\n${line}\n`);
      await git('add', '-A');
      await git('commit', '--quiet', '-m', branch);
    }
    await git('checkout', '--quiet', 'left');
    await git('rebase', '--quiet', 'right');
    expect((await readChangelogFiles(tree.path)).index).toBe(
      INDEX('### Fixed\n\n- left fix\n- right fix'),
    );
  });
});
