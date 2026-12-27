// The framework a static build ran on, as one comparable string: every `@ultimat3/*` package the
// app resolves, by name and installed version, found where Bun's resolution finds it.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
// why: Bun has no mkdtemp, recursive remove, mkdir or symlink.
import * as files from 'node:fs/promises';
// why: the same.
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir().
import { dirname, join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { frameworkVersions, linkedPackages, READS_AT_ONCE } from './budgets-inputs';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const pkg = (root: string, name: string, version: string) =>
  Bun.write(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));

describe('unit · frameworkVersions', () => {
  test('every @ultimat3 package, sorted, name@version; nothing else counts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-budgets-inputs-'));
    roots.push(root);
    await pkg(root, '@ultimat3/ui', '32.0.1');
    await pkg(root, '@ultimat3/core', '32.0.1');
    await pkg(root, 'solid-js', '1.9.0');
    expect(await frameworkVersions(root)).toBe('@ultimat3/core@32.0.1,@ultimat3/ui@32.0.1');
    await pkg(root, '@ultimat3/ui', '32.1.0');
    expect(await frameworkVersions(root)).toBe('@ultimat3/core@32.0.1,@ultimat3/ui@32.1.0');
  });

  test('a workspace app resolves the hoisted copy above it', async () => {
    const top = await mkdtemp(join(tmpdir(), 'x-budgets-inputs-top-'));
    roots.push(top);
    await pkg(top, '@ultimat3/core', '32.0.1');
    const app = join(top, 'examples', 'app');
    await Bun.write(join(app, 'package.json'), '{}');
    expect(await frameworkVersions(app)).toBe('@ultimat3/core@32.0.1');
  });

  test('a local package shadows its hoisted copy; a hoisted-only one still counts', async () => {
    const top = await mkdtemp(join(tmpdir(), 'x-budgets-inputs-mixed-'));
    roots.push(top);
    const app = join(top, 'apps', 'web');
    await pkg(app, '@ultimat3/core', '32.0.2');
    await pkg(top, '@ultimat3/core', '32.0.1');
    await pkg(top, '@ultimat3/ui', '32.0.1');
    expect(await frameworkVersions(app)).toBe('@ultimat3/core@32.0.2,@ultimat3/ui@32.0.1');
    await pkg(top, '@ultimat3/ui', '32.1.0');
    expect(await frameworkVersions(app)).toBe('@ultimat3/core@32.0.2,@ultimat3/ui@32.1.0');
  });

  // Bun resolves the nearest copy whether or not its manifest names a version: the hoisted one's
  // version would fingerprint code the build never read.
  test('a versionless local package still shadows its hoisted copy', async () => {
    const top = await mkdtemp(join(tmpdir(), 'x-budgets-inputs-versionless-'));
    roots.push(top);
    const app = join(top, 'apps', 'web');
    await Bun.write(
      join(app, 'node_modules', '@ultimat3/core', 'package.json'),
      JSON.stringify({ name: '@ultimat3/core', main: 'index.js' }),
    );
    await pkg(top, '@ultimat3/core', '32.0.1');
    await pkg(top, '@ultimat3/ui', '32.0.1');
    expect(await frameworkVersions(app)).toBe('@ultimat3/ui@32.0.1');
  });

  test('a workspace-linked install counts: every package dir is a symlink to its source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-budgets-inputs-linked-'));
    roots.push(root);
    const source = join(root, 'packages', 'core');
    await Bun.write(join(source, 'package.json'), JSON.stringify({ version: '32.0.1' }));
    await mkdir(join(root, 'app', 'node_modules', '@ultimat3'), { recursive: true });
    await symlink(source, join(root, 'app', 'node_modules', '@ultimat3', 'core'), 'dir');
    expect(await frameworkVersions(join(root, 'app'))).toBe('@ultimat3/core@32.0.1');
  });

  test('a symlinked scope dir counts too (isolated linker)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-budgets-inputs-scope-'));
    roots.push(root);
    await pkg(join(root, 'store'), '@ultimat3/ui', '32.0.1');
    await mkdir(join(root, 'app', 'node_modules'), { recursive: true });
    const scope = join(root, 'store', 'node_modules', '@ultimat3');
    await symlink(scope, join(root, 'app', 'node_modules', '@ultimat3'), 'dir');
    expect(await frameworkVersions(join(root, 'app'))).toBe('@ultimat3/ui@32.0.1');
  });

  test('none installed is undefined: no version to compare, so the mtime verdict stands', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-budgets-inputs-none-'));
    roots.push(root);
    expect(await frameworkVersions(root)).toBeUndefined();
  });
});

describe('unit · linkedPackages', () => {
  /** `at` as a link to `folder`, both below `root`. */
  const link = async (root: string, at: string, folder: string): Promise<void> => {
    await mkdir(join(root, folder), { recursive: true });
    await mkdir(dirname(join(root, at)), { recursive: true });
    await symlink(join(root, folder), join(root, at), 'dir');
  };
  const made = async (): Promise<string> => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'x-budgets-linked-')));
    roots.push(root);
    return root;
  };
  const scope = 'node_modules/@ultimat3';

  test('every package a link leads to, through the links of each, and one time each', async () => {
    const root = await made();
    await link(root, `app/${scope}/cli`, 'packages/cli');
    await link(root, `packages/cli/${scope}/render`, 'packages/render');
    // Two that name each other end.
    await link(root, `packages/render/${scope}/cli`, 'packages/cli');
    await link(root, `app/apps/web/${scope}/effects`, 'packages/effects');
    await link(root, `${scope}/ui`, 'packages/ui');
    expect([...(await linkedPackages(join(root, 'app')))].sort()).toEqual(
      ['cli', 'effects', 'render', 'ui'].map((name) => join(root, 'packages', name)),
    );
  });

  test('however many links there are, so many are read at once and no more', async () => {
    const root = await made();
    for (const from of [scope, `apps/web/${scope}`, `packages/p0/${scope}`])
      for (let one = 0; one < READS_AT_ONCE; one += 1)
        await link(root, `${from}/p${String(one)}`, `packages/p${String(one)}`);
    let [now, most] = [0, 0];
    const real = files.realpath;
    const spy = spyOn(files, 'realpath').mockImplementation((async (path: string) => {
      now += 1;
      most = Math.max(most, now);
      return await real(path).finally(() => {
        now -= 1;
      });
    }) as typeof files.realpath);
    try {
      expect(await linkedPackages(root)).toHaveLength(READS_AT_ONCE);
    } finally {
      spy.mockRestore();
    }
    expect(most).toBe(READS_AT_ONCE);
  });

  test('none for an install from the registry, however its folders are linked', async () => {
    const root = await made();
    await pkg(root, '@ultimat3/core', '33.3.0');
    const store = `node_modules/.bun/@ultimat3+ui@33.3.0/${scope}/ui`;
    await link(root, `${scope}/ui`, store);
    await link(root, `apps/web/${scope}/ui`, store);
    expect(await linkedPackages(root)).toEqual([]);
    expect(await linkedPackages(await made())).toEqual([]);
  });
});
