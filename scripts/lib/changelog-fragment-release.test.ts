// The release's acts on `.changes/`: what refuses a fragment before any file moves, the committed
// text it folds, and a cleanup that never deletes through a link, never clobbers a note written
// meanwhile and never throws.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no symlink or chmod API.
import { chmodSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { TEMP_TREE_GIT_ENV, tempTrees } from '../../packages/testing/src/temp-tree';
import { blobId, fragmentRefusals, removeFragments } from './changelog-fragment-release';
import { type Fragment, readFragments } from './changelog-fragments';
import { run } from './run';

const fragment = (name: string, text: string): Fragment => ({ path: `.changes/${name}`, text });

const trees = tempTrees();
afterAll(() => trees.dispose());

/** Where `removeFragments` holds `.changes/` in `root` while it works. */
const claimIn = (root: string): string => `${root}/.changes.releasing-${String(process.pid)}`;

/** `ls-files -z -s` as git prints it, for fragments committed with exactly `text`. */
const indexedAs = (entries: readonly (readonly [string, string])[]): string =>
  entries.map(([path, text]) => `100644 ${blobId(text)} 0\t${path}\0`).join('');

/** Root reads past a mode, and Windows has no POSIX modes: chmod there sets only read-only. */
const noModes = process.getuid?.() === 0 || process.platform === 'win32';

describe('removeFragments', () => {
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
    expect(await Bun.file(claimIn(root)).exists()).toBe(false);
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

  test('a .changes/ recreated after the claim keeps its notes; leftovers return, a clash stays in the claim', async () => {
    const root = trees.make('changelog-fragments-recreated-');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    await Bun.write(`${root}/.changes/2-b.md`, '### Fixed\n\n- b fix\n');
    await Bun.write(`${root}/.changes/3-c.md`, '### Fixed\n\n- c fix\n');
    await Bun.write(`${root}/.changes/README.txt`, 'not a fragment\n');
    const read = await readFragments(root);
    const claim = claimIn(root);
    const found = await removeFragments(root, read, {
      // An editor, mid-cleanup: two notes changed in the claim, and a fresh .changes/ with a new
      // note and one under a name the claim still holds.
      afterClaim: async () => {
        await Bun.write(`${claim}/2-b.md`, '### Fixed\n\n- b fix, edited\n');
        await Bun.write(`${claim}/3-c.md`, '### Fixed\n\n- c fix, edited\n');
        await Bun.write(`${root}/.changes/9-new.md`, '### Added\n\n- a new note\n');
        await Bun.write(`${root}/.changes/3-c.md`, '### Fixed\n\n- c, saved anew\n');
      },
    });
    expect(found.map((one) => one.at)).toEqual([
      '.changes/2-b.md',
      '.changes/3-c.md',
      '.changes/3-c.md',
    ]);
    expect(found[2]?.cause).toContain(`stays in ${claim}`);
    expect(await Bun.file(`${root}/.changes/1-a.md`).exists()).toBe(false);
    expect(await Bun.file(`${root}/.changes/2-b.md`).text()).toContain('b fix, edited');
    expect(await Bun.file(`${root}/.changes/README.txt`).text()).toBe('not a fragment\n');
    expect(await Bun.file(`${root}/.changes/9-new.md`).text()).toContain('a new note');
    expect(await Bun.file(`${root}/.changes/3-c.md`).text()).toContain('saved anew');
    expect(await Bun.file(`${claim}/3-c.md`).text()).toContain('c fix, edited');
  });

  test('.changes recreated as a file after the claim: a finding, and both copies intact', async () => {
    const root = trees.make('changelog-fragments-asfile-');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    const read = await readFragments(root);
    const claim = claimIn(root);
    const found = await removeFragments(root, read, {
      afterClaim: async () => {
        await Bun.write(`${claim}/1-a.md`, '### Fixed\n\n- a fix, edited\n');
        await Bun.write(`${root}/.changes`, 'a file now\n');
      },
    });
    expect(found.map((one) => [one.at, one.code])).toEqual([
      ['.changes/1-a.md', 'X_CHANGELOG_FRAGMENT_INVALID'],
      ['.changes', 'X_CHANGELOG_FRAGMENT_INVALID'],
    ]);
    expect(found[1]?.cause).toContain('it is not a regular directory');
    expect(await Bun.file(`${root}/.changes`).text()).toBe('a file now\n');
    expect(await Bun.file(`${claim}/1-a.md`).text()).toContain('edited');
  });
});

describe('fragmentRefusals', () => {
  test('a release refuses a fragment git does not track, and asks git nothing over none', async () => {
    const root = trees.make('changelog-fragments-tracked-');
    mkdirSync(`${root}/.changes`);
    const asked: string[] = [];
    const tracked = '### Fixed\n\n- tracked\n';
    const accented = '### Fixed\n\n- tracked, non-ASCII\n';
    const broken = '### Fixed\n\n- tracked, a line break in its name\n';
    const git = async (command: readonly string[]) => {
      asked.push(command.join(' '));
      return {
        ok: true,
        output: indexedAs([
          ['.changes/1-tracked.md', tracked],
          ['.changes/2-café.md', accented],
          ['.changes/3-new\nline.md', broken],
        ]),
      };
    };
    expect(await fragmentRefusals(root, [], git)).toEqual({ findings: [], verified: [] });
    expect(asked).toEqual([]);
    const checked = await fragmentRefusals(
      root,
      [
        fragment('1-tracked.md', tracked),
        // Git's line output would quote this name; the NUL-delimited listing names it as written.
        fragment('2-café.md', accented),
        // Only the NUL ends a record: a line break inside the path is part of it.
        fragment('3-new\nline.md', broken),
        fragment('2-ignored.md', '### Fixed\n\n- only on this machine\n'),
      ],
      git,
    );
    expect(checked.findings.map((one) => one.at)).toEqual(['.changes/2-ignored.md']);
    expect(asked).toEqual(['git ls-files -z -s -- .changes']);
    expect(checked.findings[0]?.cause).toContain('not tracked by git');
  });

  test('a tracked fragment whose bytes are not its committed blob is refused (assume-unchanged)', async () => {
    const root = trees.make('changelog-fragments-blob-');
    mkdirSync(`${root}/.changes`);
    const git = async (command: readonly string[]) => ({
      ok: true,
      output:
        command[1] === 'hash-object'
          ? blobId('### Fixed\n\n- edited locally, hidden from status\n')
          : indexedAs([['.changes/1-a.md', '### Fixed\n\n- as committed\n']]),
    });
    const { findings, verified } = await fragmentRefusals(
      root,
      [fragment('1-a.md', '### Fixed\n\n- edited locally, hidden from status\n')],
      git,
    );
    expect(findings.map((one) => one.cause)).toEqual([
      expect.stringContaining('is not the blob git holds'),
    ]);
    expect(verified).toEqual([]);
  });

  test('a text eol=crlf checkout is the blob git holds, and folds the committed text', async () => {
    const root = trees.make('changelog-fragments-crlf-');
    const git = (command: readonly string[], options: { readonly cwd: string }) =>
      run(command, { cwd: options.cwd, env: TEMP_TREE_GIT_ENV });
    const must = async (...args: string[]) => {
      const out = await git(
        ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args],
        {
          cwd: root,
        },
      );
      expect({ args, ok: out.ok }).toEqual({ args, ok: true });
    };
    await must('init', '--quiet', '-b', 'main');
    await Bun.write(`${root}/.gitattributes`, '*.md text eol=crlf\n');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    await must('add', '-A');
    await must('commit', '--quiet', '-m', 'base');
    // A fresh checkout of the note: CRLF on disk over the LF blob.
    rmSync(`${root}/.changes/1-a.md`);
    await must('checkout', '--', '.changes');
    expect(await Bun.file(`${root}/.changes/1-a.md`).text()).toBe('### Fixed\r\n\r\n- a fix\r\n');
    const { findings, verified } = await fragmentRefusals(root, await readFragments(root), git);
    expect(findings).toEqual([]);
    expect(verified.map((one) => [one.path, one.text.includes('\r')])).toEqual([
      ['.changes/1-a.md', false],
    ]);
  });

  test("blobId is git's own id for the bytes", async () => {
    const dir = trees.make('changelog-fragments-hash-');
    const text = '### Fixed\n\n- café, über\n';
    await Bun.write(`${dir}/a.md`, text);
    const hashed = await run(['git', 'hash-object', `${dir}/a.md`], { cwd: dir });
    expect(hashed.output.trim()).toBe(blobId(text));
  });

  test.skipIf(noModes)(
    'a .changes/ this user cannot write, or a root it cannot rename in, is refused',
    async () => {
      const git = async () => ({
        ok: true,
        output: indexedAs([['.changes/1-a.md', '### Fixed\n\n- a fix\n']]),
      });
      const notes = [fragment('1-a.md', '### Fixed\n\n- a fix\n')];
      for (const locked of ['.changes', '.'] as const) {
        const root = trees.make('changelog-fragments-perm-');
        await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
        // Searchable, not writable: the other of the two stays writable.
        chmodSync(`${root}/${locked}`, 0o500);
        try {
          const { findings } = await fragmentRefusals(root, notes, git);
          expect({ locked, causes: findings.map((one) => one.cause) }).toEqual({
            locked,
            causes: [expect.stringContaining('not writable')],
          });
        } finally {
          chmodSync(`${root}/${locked}`, 0o700);
        }
      }
    },
  );
});
