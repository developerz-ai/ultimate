// `linkWorkspace`, the run-time half of a contract scaffold: after it, the app's `node_modules`
// resolves every root dependency and every `@ultimat3/*` package to THIS checkout, by name — the
// one thing `generate-sign-in.contract.test.ts` needs before it can `bun test` the generated code.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive, no realpath, no symlink and no recursive delete.
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { linkWorkspace } from './generate-sign-in-fixture';
import { DIR_LINK, workspaceRoot } from './scaffold-typecheck-fixture';

const dirs: string[] = [];
const freshDir = (): string => {
  const path = mkdtempSync(join(tmpdir(), 'x-link-workspace-'));
  dirs.push(path);
  return path;
};

/**
 * A real entry from a known-non-empty directory, narrowed for the compiler without a cast: an
 * `expect(...).toBeDefined()` is a runtime assertion, and `noUncheckedIndexedAccess` keeps the
 * indexed value `string | undefined` right through it (`tsconfig.tests.json`).
 */
const firstEntry = (dir: string): string => {
  const [entry] = readdirSync(dir);
  if (entry === undefined) return expect.unreachable(`no entry in ${dir}`);
  return entry;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const dir = freshDir();

describe('linkWorkspace', () => {
  test('every root dependency and every @ultimat3 package resolves to the checkout', async () => {
    await linkWorkspace(dir);
    const root = workspaceRoot();

    const modules = join(dir, 'node_modules');
    for (const entry of readdirSync(join(root, 'node_modules'))) {
      expect(realpathSync(join(modules, entry))).toBe(
        realpathSync(join(root, 'node_modules', entry)),
      );
    }
    // By the manifest's NAME, not the directory's: the scope holds exactly the publishable set.
    const linked = readdirSync(join(modules, '@ultimat3')).sort();
    expect(linked).toContain('core');
    expect(linked).toContain('cli');
    expect(realpathSync(join(modules, '@ultimat3', 'core'))).toBe(
      realpathSync(join(root, 'packages', 'core')),
    );
    const core: unknown = await Bun.file(join(modules, '@ultimat3', 'core', 'package.json')).json();
    expect(core).toMatchObject({ name: '@ultimat3/core' });
  });

  test('a second call on the same directory succeeds and keeps every link', async () => {
    const again = freshDir();
    await linkWorkspace(again);
    // Sequential, not a race: the deterministic form of "another worker got there first".
    await linkWorkspace(again);

    const root = workspaceRoot();
    const modules = join(again, 'node_modules');
    const rootEntries = readdirSync(join(root, 'node_modules'));
    expect(rootEntries.length).toBeGreaterThan(0);
    for (const entry of rootEntries) {
      expect(realpathSync(join(modules, entry))).toBe(
        realpathSync(join(root, 'node_modules', entry)),
      );
    }
    expect(readdirSync(join(modules, '@ultimat3'))).toContain('core');
    expect(realpathSync(join(modules, '@ultimat3', 'core'))).toBe(
      realpathSync(join(root, 'packages', 'core')),
    );
  });

  test('a correct link placed in advance is accepted', async () => {
    const ahead = freshDir();
    const root = workspaceRoot();
    const modules = join(ahead, 'node_modules');
    const scope = join(modules, '@ultimat3');
    mkdirSync(scope, { recursive: true });
    const rootEntry = firstEntry(join(root, 'node_modules'));
    symlinkSync(join(root, 'node_modules', rootEntry), join(modules, rootEntry), DIR_LINK);
    symlinkSync(join(root, 'packages', 'core'), join(scope, 'core'), DIR_LINK);

    await linkWorkspace(ahead);
    expect(realpathSync(join(modules, rootEntry))).toBe(
      realpathSync(join(root, 'node_modules', rootEntry)),
    );
    expect(realpathSync(join(scope, 'core'))).toBe(realpathSync(join(root, 'packages', 'core')));
  });

  test('a wrong-target symlink at an expected link path is refused', async () => {
    const clash = freshDir();
    const root = workspaceRoot();
    const modules = join(clash, 'node_modules');
    const scope = join(modules, '@ultimat3');
    mkdirSync(scope, { recursive: true });
    // Point the package link at another real directory: `realpathSync` succeeds but differs.
    symlinkSync(join(root, 'packages', 'cli'), join(scope, 'core'), DIR_LINK);

    await expect(linkWorkspace(clash)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(realpathSync(join(scope, 'core'))).toBe(realpathSync(join(root, 'packages', 'cli')));
  });

  test('a dangling symlink at an expected link path is refused', async () => {
    const clash = freshDir();
    const root = workspaceRoot();
    const modules = join(clash, 'node_modules');
    const scope = join(modules, '@ultimat3');
    mkdirSync(scope, { recursive: true });
    // A dangling link is a symlink, but `realpathSync` throws on it. That must be a mismatch,
    // never a success and never a different error leaking out of the idempotent path.
    symlinkSync(join(root, 'packages', 'no-such-package'), join(scope, 'core'), DIR_LINK);

    await expect(linkWorkspace(clash)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(lstatSync(join(scope, 'core')).isSymbolicLink()).toBe(true);
  });

  test('a regular file at an expected link path is refused', async () => {
    const clash = freshDir();
    const modules = join(clash, 'node_modules');
    const scope = join(modules, '@ultimat3');
    mkdirSync(scope, { recursive: true });
    const rootEntry = firstEntry(join(workspaceRoot(), 'node_modules'));
    writeFileSync(join(modules, rootEntry), 'not a symlink');

    await expect(linkWorkspace(clash)).rejects.toMatchObject({ code: 'EEXIST' });
    // The blocking file is left exactly where it was: no silent overwrite, no successful setup.
    expect(lstatSync(join(modules, rootEntry)).isFile()).toBe(true);
  });

  test('a non-EEXIST filesystem error propagates unchanged', async () => {
    const blocked = freshDir();
    // A file where the node_modules directory must be created makes the very first recursive
    // mkdir in `linkWorkspace` fail with a real ENOTDIR. Nothing is mocked or injected: the OS
    // error must pass through untouched, not be swallowed as an idempotent retry.
    writeFileSync(join(blocked, 'node_modules'), 'not a directory');

    await expect(linkWorkspace(blocked)).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});
