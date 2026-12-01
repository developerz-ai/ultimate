// The release's cleanup of `.changes/` after the bump: promoted notes move to a recoverable copy,
// never through a link or a directory swapped since it was checked, never over a note written
// meanwhile, never with a throw; a recreated `.changes/` keeps the claimed one's mode only in its
// group, and one that grants more than the claim gets no leftover.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no symlink, chmod, rename, mode read or descriptor write API.
import {
  chmodSync,
  chownSync,
  closeSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeSync,
} from 'node:fs';
import { tempTrees } from '../../packages/testing/src/temp-tree';
import { reserveArchive } from './changelog-fragment-preflight';
import { removeFragments, restoredMode, widens } from './changelog-fragment-release';
import { readFragments } from './changelog-fragments';

const trees = tempTrees();
afterAll(() => trees.dispose());

/** Where `removeFragments` holds `.changes/` in `root` while it works. */
const claimIn = (root: string): string => `${root}/.changes.releasing-${String(process.pid)}`;

/** Where a test's release keeps the notes it promoted: made as the release makes it. */
const copiesIn = (root: string): string => reserveArchive(root, '1.0.0').path ?? `${root}/none`;

/** Root reads past a mode, and Windows has no POSIX modes. */
const noModes = process.getuid?.() === 0 || process.platform === 'win32';

describe('removeFragments', () => {
  test('a fragment edited while the release ran is kept and named, the rest removed', async () => {
    const root = trees.make('changelog-fragments-edited-');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    await Bun.write(`${root}/.changes/2-b.md`, '### Fixed\n\n- b fix\n');
    const read = await readFragments(root);
    await Bun.write(`${root}/.changes/2-b.md`, '### Fixed\n\n- b fix, edited\n');
    const { findings: kept, keptIn, moved } = await removeFragments(root, read, copiesIn(root));
    expect(kept.map((one) => one.at)).toEqual(['.changes/2-b.md']);
    expect(await Bun.file(`${root}/.changes/1-a.md`).exists()).toBe(false);
    expect(await Bun.file(`${root}/.changes/2-b.md`).text()).toContain('edited');
    expect(await Bun.file(claimIn(root)).exists()).toBe(false);
    // Moved, not deleted: the promoted note is recoverable from the copy the release names.
    expect(moved).toBe(1);
    expect(keptIn?.startsWith(`${root}/.changes.released-v1.0.0-`)).toBe(true);
    expect(await Bun.file(`${keptIn}/1-a.md`).text()).toBe('### Fixed\n\n- a fix\n');
  });

  test('.changes/ swapped for a link after the read: nothing is removed through it', async () => {
    const root = trees.make('changelog-fragments-swapped-');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    const read = await readFragments(root);
    const outside = trees.make('changelog-fragments-target-');
    await Bun.write(`${outside}/1-a.md`, '### Fixed\n\n- a fix\n');
    rmSync(`${root}/.changes`, { recursive: true });
    symlinkSync(outside, `${root}/.changes`);
    const { findings } = await removeFragments(root, read, copiesIn(root));
    expect(findings.map((one) => one.at)).toEqual(['.changes']);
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
    const { findings: found } = await removeFragments(root, read, copiesIn(root), {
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
    const { findings: found } = await removeFragments(root, read, copiesIn(root), {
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

  test('the claim swapped for a link before a move: nothing is moved through it, and it says so', async () => {
    const root = trees.make('changelog-fragments-claimswap-');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    const read = await readFragments(root);
    const outside = trees.make('changelog-fragments-claimswap-target-');
    await Bun.write(`${outside}/1-a.md`, '### Fixed\n\n- a fix\n');
    const claim = claimIn(root);
    const { findings, keptIn } = await removeFragments(root, read, copiesIn(root), {
      // After the note was read and matched, before it moves: the claim becomes a link outside.
      beforeMove: () => {
        renameSync(claim, `${root}/moved-claim`);
        symlinkSync(outside, claim);
      },
    });
    expect(findings.map((one) => [one.at, one.cause])).toEqual([
      ['.changes', expect.stringContaining('is no longer the directory the release claimed')],
    ]);
    expect(await Bun.file(`${outside}/1-a.md`).exists()).toBe(true);
    expect(await Bun.file(`${root}/moved-claim/1-a.md`).exists()).toBe(true);
    expect(keptIn).toBeUndefined();
  });

  test('.changes/ swapped for a link before a leftover returns: it stays in the claim, named', async () => {
    const root = trees.make('changelog-fragments-destswap-');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    await Bun.write(`${root}/.changes/README.txt`, 'not a fragment\n');
    const read = await readFragments(root);
    const outside = trees.make('changelog-fragments-destswap-target-');
    const { findings } = await removeFragments(root, read, copiesIn(root), {
      beforeMove: (from) => {
        if (!from.endsWith('README.txt')) return;
        rmSync(`${root}/.changes`, { recursive: true });
        symlinkSync(outside, `${root}/.changes`);
      },
    });
    expect(findings.map((one) => [one.at, one.cause])).toEqual([
      ['.changes', expect.stringContaining('it was replaced during the release')],
    ]);
    expect(await Bun.file(`${outside}/README.txt`).exists()).toBe(false);
    expect(await Bun.file(`${claimIn(root)}/README.txt`).text()).toBe('not a fragment\n');
  });

  test('a save through a descriptor opened before the cleanup is never lost', async () => {
    const root = trees.make('changelog-fragments-descriptor-');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    await Bun.write(`${root}/.changes/2-b.md`, '### Fixed\n\n- b fix\n');
    const read = await readFragments(root);
    const opened: Record<string, number> = {};
    const { findings, keptIn } = await removeFragments(root, read, copiesIn(root), {
      // An editor holds both notes open; it saves 2-b between the release's read and its move.
      beforeMove: (from) => {
        const name = from.slice(from.lastIndexOf('/') + 1);
        opened[name] = openSync(from, 'r+');
        if (name === '2-b.md') writeSync(opened[name], '### Fixed\n\n- b fix, saved late\n', 0);
      },
    });
    // 1-a is saved after the cleanup: the write lands in the kept copy, which still exists.
    writeSync(opened['1-a.md'] ?? -1, '### Fixed\n\n- a fix, saved later\n', 0);
    for (const fd of Object.values(opened)) closeSync(fd);
    expect(findings.map((one) => [one.at, one.cause])).toEqual([
      ['.changes/2-b.md', expect.stringContaining('changed while the release ran')],
    ]);
    expect(await Bun.file(`${keptIn}/1-a.md`).text()).toContain('saved later');
    expect(await Bun.file(`${root}/.changes/2-b.md`).text()).toContain('saved late');
    expect(await Bun.file(`${keptIn}/2-b.md`).exists()).toBe(false);
  });

  test.skipIf(noModes)("a recreated .changes/ keeps the claimed one's mode", async () => {
    const root = trees.make('changelog-fragments-mode-');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
    await Bun.write(`${root}/.changes/README.txt`, 'kept, and private\n');
    chmodSync(`${root}/.changes`, 0o700);
    const read = await readFragments(root);
    const before = process.umask(0o022);
    try {
      expect((await removeFragments(root, read, copiesIn(root))).findings).toEqual([]);
    } finally {
      process.umask(before);
    }
    expect(statSync(`${root}/.changes`).mode & 0o7777).toBe(0o700);
    expect(await Bun.file(`${root}/.changes/README.txt`).text()).toBe('kept, and private\n');
  });

  test.skipIf(noModes)(
    'a .changes/ recreated wider than the claim gets no leftover: it stays in the claim, named',
    async () => {
      const root = trees.make('changelog-fragments-wider-');
      await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
      await Bun.write(`${root}/.changes/README.txt`, 'private\n');
      chmodSync(`${root}/.changes`, 0o700);
      const read = await readFragments(root);
      const { findings } = await removeFragments(root, read, copiesIn(root), {
        // An editor recreates .changes/ world-readable while the private claim is held.
        afterClaim: () => {
          mkdirSync(`${root}/.changes`);
          chmodSync(`${root}/.changes`, 0o755);
        },
      });
      expect(findings.map((one) => [one.at, one.cause])).toEqual([
        ['.changes', expect.stringContaining('grants more access than the one claimed')],
      ]);
      expect(await Bun.file(`${root}/.changes/README.txt`).exists()).toBe(false);
      expect(await Bun.file(`${claimIn(root)}/README.txt`).text()).toBe('private\n');
    },
  );

  // A second group this user belongs to: the claim's group a recreated .changes/ must take.
  const other = process.getgroups?.().find((gid) => gid !== process.getgid?.());
  test.skipIf(noModes || other === undefined)(
    "a recreated .changes/ takes the claim's group before its group-private mode",
    async () => {
      const root = trees.make('changelog-fragments-group-');
      await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix\n');
      await Bun.write(`${root}/.changes/README.txt`, 'for the group\n');
      chownSync(`${root}/.changes`, -1, other ?? -1);
      chmodSync(`${root}/.changes`, 0o770);
      const read = await readFragments(root);
      expect((await removeFragments(root, read, copiesIn(root))).findings).toEqual([]);
      const made = statSync(`${root}/.changes`);
      expect({ gid: made.gid, mode: made.mode & 0o7777 }).toEqual({
        gid: other ?? -1,
        mode: 0o770,
      });
    },
  );
});

describe('restoredMode', () => {
  test("the claim's mode in its group, owner-only in any other", () => {
    expect(restoredMode({ mode: 0o42770 }, true)).toBe(0o2770);
    expect(restoredMode({ mode: 0o42770 }, false)).toBe(0o700);
  });
});

describe('widens', () => {
  test.each([
    ['the same mode and group', 0o700, 1, 0o700, 1, false],
    ['an other bit the claim lacked', 0o750, 1, 0o755, 1, true],
    ['a group bit the claim lacked', 0o700, 1, 0o740, 1, true],
    ['group access for another group', 0o770, 1, 0o770, 2, true],
    ['another group with no group access', 0o700, 1, 0o700, 2, false],
    ['narrower than the claim', 0o755, 1, 0o700, 1, false],
  ] as const)('%s', (_, claimMode, claimGid, destMode, destGid, wider) => {
    const claim = { mode: claimMode, gid: claimGid };
    expect(widens(claim, { mode: destMode, gid: destGid })).toBe(wider);
  });
});
