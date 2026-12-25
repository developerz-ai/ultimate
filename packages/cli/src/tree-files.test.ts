// The walk against a tree that changes under it. No luck in it: `skips` is asked right before a
// directory is opened, so the test deletes it there, where the glob it replaced threw `ENOENT`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, no recursive remove and no symlink.
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { thrownBy } from './thrown-by-fixture';
import { treeFiles } from './tree-files';

let root = '';
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ultimate-tree-files-'));
  for (const path of ['a.ts', 'src/b.ts', 'src/deep/c.ts', '.x/pgdata/d.ts']) {
    await Bun.write(join(root, path), '');
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const walked = (skips: (directory: string) => boolean = () => false): readonly string[] =>
  [...treeFiles(root, skips)].sort();

describe('unit · treeFiles', () => {
  test('every file, dot-directories too, and nothing under a directory that is skipped', () => {
    expect(walked()).toEqual(['.x/pgdata/d.ts', 'a.ts', 'src/b.ts', 'src/deep/c.ts']);
    const asked: string[] = [];
    const kept = walked((directory) => {
      asked.push(directory);
      return directory === '.x/';
    });
    expect(kept).toEqual(['a.ts', 'src/b.ts', 'src/deep/c.ts']);
    expect(asked.sort()).toEqual(['.x/', 'src/', 'src/deep/']);
  });

  test('a directory deleted after it was listed holds no file, and the rest is still read', () => {
    const kept = walked((directory) => {
      if (directory === 'src/deep/') rmSync(join(root, directory), { recursive: true });
      return false;
    });
    expect(kept).toEqual(['.x/pgdata/d.ts', 'a.ts', 'src/b.ts']);
  });

  test('a link is neither a file nor a way in, so a loop ends', () => {
    symlinkSync(root, join(root, 'src/loop'));
    symlinkSync(join(root, 'a.ts'), join(root, 'src/link.ts'));
    expect(walked()).toEqual(['.x/pgdata/d.ts', 'a.ts', 'src/b.ts', 'src/deep/c.ts']);
  });

  test('a root that is not there is a refusal, never an empty tree', () => {
    expect(thrownBy(() => [...treeFiles(join(root, 'gone'), () => false)]).code).toBe('ENOENT');
  });
});
