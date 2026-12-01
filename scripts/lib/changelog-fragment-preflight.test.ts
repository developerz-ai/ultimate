// The checks before a release moves a file: what refuses a fragment (unread, untracked, not the
// blob git holds, or one a sticky `.changes/` would not let this user remove) and the committed
// text each verified one folds as; and the archive the promoted notes go to, made before the bump.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun has no chmod API.
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { TEMP_TREE_GIT_ENV, tempTrees } from '../../packages/testing/src/temp-tree';
import {
  blobId,
  fragmentRefusals,
  reserveArchive,
  stickyRefusals,
} from './changelog-fragment-preflight';
import { type Fragment, readFragments } from './changelog-fragments';
import { REPO_SCAN_TIMEOUT_MS, repoRoot, run } from './run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const fragment = (name: string, text: string): Fragment => ({ path: `.changes/${name}`, text });

const trees = tempTrees();
afterAll(() => trees.dispose());

/** `ls-files -z -s` as git prints it, for fragments committed with exactly `text`. */
const indexedAs = (entries: readonly (readonly [string, string])[]): string =>
  entries.map(([path, text]) => `100644 ${blobId(text)} 0\t${path}\0`).join('');

/** Root reads past a mode, and Windows has no POSIX modes: chmod there sets only read-only. */
const noModes = process.getuid?.() === 0 || process.platform === 'win32';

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
    const git = (
      command: readonly string[],
      options: { readonly cwd: string; readonly stdin?: string },
    ) => run(command, { ...options, env: TEMP_TREE_GIT_ENV });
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

  test('git judges the text read, never the file as it is when asked', async () => {
    const root = trees.make('changelog-fragments-snapshot-');
    const git = (
      command: readonly string[],
      options: { readonly cwd: string; readonly stdin?: string },
    ) => run(command, { ...options, env: TEMP_TREE_GIT_ENV });
    const must = async (...args: string[]) => {
      const out = await git(
        ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args],
        { cwd: root },
      );
      expect({ args, ok: out.ok }).toEqual({ args, ok: true });
    };
    await must('init', '--quiet', '-b', 'main');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- as committed\n');
    await must('add', '-A');
    await must('commit', '--quiet', '-m', 'base');
    // A hidden draft is read, then the committed text is put back before git is asked.
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- an unpublished draft\n');
    const read = await readFragments(root);
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- as committed\n');
    const { findings, verified } = await fragmentRefusals(root, read, git);
    expect(findings.map((one) => one.cause)).toEqual([
      expect.stringContaining('is not the blob git holds'),
    ]);
    expect(verified).toEqual([]);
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

  test.skipIf(process.platform === 'win32')(
    'a sticky .changes/ another user owns refuses a note this user does not own, before the bump',
    async () => {
      const root = trees.make('changelog-fragments-sticky-');
      await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
      chmodSync(`${root}/.changes`, 0o1777);
      const git = async () => ({
        ok: true,
        output: indexedAs([['.changes/1-a.md', '### Fixed\n\n- a fix\n']]),
      });
      const notes = [fragment('1-a.md', '### Fixed\n\n- a fix\n')];
      // Run as someone else: neither the directory nor the note is theirs, though both are writable.
      const other = (process.getuid?.() ?? 0) + 1;
      const { findings } = await fragmentRefusals(root, notes, git, { uid: other });
      expect(findings.map((one) => [one.at, one.cause])).toEqual([
        ['.changes/1-a.md', expect.stringContaining('owned by another user in a sticky directory')],
      ]);
      // As the owner of both, the same tree passes.
      const own = { uid: process.getuid?.() };
      expect((await fragmentRefusals(root, notes, git, own)).findings).toEqual([]);
    },
  );
});

describe('reserveArchive', () => {
  test('a fresh directory beside .changes/, on its filesystem, that git ignores', async () => {
    const root = trees.make('changelog-fragments-archive-');
    mkdirSync(`${root}/.changes`);
    const { path, findings } = reserveArchive(root, '1.2.3');
    expect(findings).toBeUndefined();
    expect(path?.startsWith(`${root}/.changes.released-v1.2.3-`)).toBe(true);
    const ignored = await run(
      ['git', 'check-ignore', '-q', '--no-index', '.changes.released-v1-x/'],
      {
        cwd: repoRoot(),
      },
    );
    expect(ignored.ok).toBe(true);
  });

  test.skipIf(noModes)('a root the archive cannot be made in refuses the release', () => {
    const root = trees.make('changelog-fragments-archive-locked-');
    mkdirSync(`${root}/.changes`);
    chmodSync(root, 0o500);
    try {
      expect(reserveArchive(root, '1.2.3').findings?.map((one) => one.cause)).toEqual([
        expect.stringContaining('could not keep the fragments it promotes'),
      ]);
    } finally {
      chmodSync(root, 0o700);
    }
  });
});

describe('stickyRefusals', () => {
  const STICKY = 0o41777;
  const PLAIN = 0o40777;
  test.each([
    ['a directory without the sticky bit', PLAIN, 2, 1000, []],
    ['a sticky directory this user owns', STICKY, 1000, 1000, []],
    ['root, who removes anything', STICKY, 2, 0, []],
    ['a sticky directory another user owns', STICKY, 2, 1000, ['.changes/2-theirs.md']],
  ] as const)('%s', (_, mode, owner, uid, refused) => {
    const entries = [
      ['.changes/1-mine.md', { uid: 1000 }],
      ['.changes/2-theirs.md', { uid: 2 }],
    ] as const;
    const found = stickyRefusals({ mode, uid: owner }, entries, uid);
    expect(found.map((one) => one.at)).toEqual([...refused]);
  });
});
