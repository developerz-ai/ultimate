// The stored result of a typecheck across an install, with the real compiler: what `bun add` ends is
// not reported again, what `bun remove` breaks is not green, and nothing else costs a cold run.

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
// why: Bun ships no symlink, no `utimes` and no delete of its own: the three an install does.
import { mkdir, rm, symlink, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTrees } from '@ultimat3/testing';
import { exec, type Runner } from './exec';
import { RUN_INSTALLED } from './installed-tool';
import { installDigest, onThisInstall, TYPECHECK_INSTALL_FILE } from './typecheck-install';
import { typecheckStep } from './verify-typecheck';

const TSC = join(import.meta.dir, '../../../node_modules/.bin/tsc');
const trees = tempTrees();
afterAll(() => trees.dispose());

const OPTIONS = {
  target: 'ES2023',
  module: 'ESNext',
  moduleResolution: 'bundler',
  types: [],
  strict: true,
  noEmit: true,
  declaration: true,
};
type Mode = '-p' | '-b';

const write = (root: string, path: string, value: unknown): Promise<number> =>
  Bun.write(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));

const stored = (name: string, version: string): string =>
  `node_modules/.bun/@fw+${name}@${version}/node_modules/@fw/${name}`;

async function link(root: string, at: string, to: string): Promise<void> {
  await mkdir(dirname(join(root, at)), { recursive: true });
  await symlink(join(root, to), join(root, at));
}

/** What `packages/db` lists, in the lockfile and as the links an isolated install gives it. */
async function install(root: string, listed: readonly string[]): Promise<void> {
  await rm(join(root, 'packages/db/node_modules'), { recursive: true, force: true });
  for (const name of listed) {
    await link(root, `packages/db/node_modules/@fw/${name}`, stored(name, '1.0.0'));
  }
  const dependencies = Object.fromEntries(listed.map((name) => [`@fw/${name}`, '1.0.0']));
  await write(root, 'packages/db/package.json', { name: '@app/db', dependencies });
  await write(root, 'bun.lock', { workspaces: { 'packages/db': { dependencies } } });
}

/** An app whose `packages/db` exports a value of a type that `@fw/schema` declares. */
async function app(mode: Mode): Promise<string> {
  const root = trees.make('typecheck-install-');
  const config = { compilerOptions: { ...OPTIONS, composite: true }, include: ['src'] };
  await write(root, 'package.json', { name: 'app', workspaces: ['packages/*'] });
  if (mode === '-p') await write(root, 'tsconfig.json', { ...config, include: ['packages'] });
  else {
    await write(root, 'tsconfig.json', { files: [], references: [{ path: 'packages/db' }] });
    await write(root, 'packages/db/tsconfig.json', config);
  }
  await write(
    root,
    'packages/db/src/index.ts',
    "import { entity } from '@fw/entity';\nexport const post = entity();\n",
  );
  const manifest = { version: '1.0.0', exports: { '.': { types: './index.d.ts' } } };
  for (const [name, source] of [
    ['schema', 'export interface Shape { readonly a: string }\n'],
    [
      'entity',
      "import type { Shape } from '@fw/schema';\nexport declare const entity: () => Shape;\n",
    ],
  ] as const) {
    await write(root, `${stored(name, '1.0.0')}/package.json`, {
      name: `@fw/${name}`,
      ...manifest,
    });
    await write(root, `${stored(name, '1.0.0')}/index.d.ts`, source);
  }
  await link(
    root,
    'node_modules/.bun/@fw+entity@1.0.0/node_modules/@fw/schema',
    stored('schema', '1.0.0'),
  );
  return root;
}

const raw = async (root: string, mode: Mode): Promise<number> =>
  (await exec([TSC, mode, ...(mode === '-p' ? ['.'] : [])], { cwd: root })).code;

/** The installed compiler at its path: a fixture has no `node_modules/.bin` of its own. */
const installed: Runner = (command, options) =>
  exec([TSC, ...command.slice(RUN_INSTALLED.length + 1)], options);

const step = (root: string) =>
  typecheckStep({ root, env: { NODE_ENV: 'test' }, runner: installed });

describe('unit · a stored typecheck is good for the install it was made against', () => {
  describe.each(['-p', '-b'] as const)('tsc %s', (mode) => {
    test('an error that an added package ends is gone', async () => {
      const root = await app(mode);
      await install(root, ['entity']);
      const red = await step(root);
      expect(red.findings[0]?.cause).toContain("without a reference to 'Shape'");
      expect(red.findings[0]?.fix).toBe(
        'bun add @fw/schema@1.0.0 --cwd packages/db   # packages/db/package.json lists no @fw/schema, and a type it exports comes from there; then: x verify --only typecheck',
      );
      await install(root, ['entity', 'schema']);
      // The defect, pinned: the compiler alone repeats what it stored.
      expect(await raw(root, mode)).not.toBe(0);
      expect((await step(root)).findings).toEqual([]);
    }, 60_000);

    test('an error that a removed package makes is found', async () => {
      const root = await app(mode);
      await install(root, ['entity', 'schema']);
      expect((await step(root)).ok).toBe(true);
      await install(root, ['entity']);
      expect(await raw(root, mode)).toBe(0);
      expect((await step(root)).ok).toBe(false);
    }, 60_000);
  });

  // `tsc -b` goes by date, and an install hardlinks files older than the result (#450).
  test('a package replaced in place by older files is read again, tsc -b included', async () => {
    const root = await app('-b');
    await install(root, ['entity', 'schema']);
    await write(
      root,
      'packages/db/src/index.ts',
      "import { n } from 'dep';\nexport const one: number = n;\n",
    );
    const old = new Date('2020-01-01T00:00:00Z');
    const dep = async (version: string, type: string): Promise<void> => {
      await write(root, 'node_modules/dep/package.json', { name: 'dep', version });
      await write(root, 'node_modules/dep/index.d.ts', `export declare const n: ${type};\n`);
      for (const name of ['package.json', 'index.d.ts']) {
        await utimes(join(root, 'node_modules/dep', name), old, old);
      }
    };
    await dep('1.0.0', 'number');
    expect((await step(root)).ok).toBe(true);
    await dep('2.0.0', 'string');
    expect(await raw(root, '-b')).toBe(0);
    expect((await step(root)).ok).toBe(false);
  }, 60_000);

  // The real installer: a dependency that is a folder has one version and one line in the lockfile for good, and
  // is hardlinked with the dates its files have there.
  test.each(['isolated', 'hoisted'] as const)(
    'a dependency that is a folder is read again once it holds something else, %s',
    async (linker) => {
      const root = trees.make('typecheck-folder-');
      const old = new Date('2020-01-01T00:00:00Z');
      const vendored = async (type: string): Promise<void> => {
        await write(root, 'vendor/dep/index.d.ts', `export declare const n: ${type};\n`);
        await utimes(join(root, 'vendor/dep/index.d.ts'), old, old);
        const bun = [process.execPath, 'install', '--linker', linker];
        expect((await exec(bun, { cwd: root })).code).toBe(0);
      };
      await write(root, 'package.json', { name: 'app', workspaces: ['packages/*'] });
      await write(root, 'vendor/dep/package.json', {
        name: '@s/dep',
        version: '1.0.0',
        types: './index.d.ts',
      });
      await write(root, 'packages/db/package.json', {
        name: '@app/db',
        dependencies: { '@s/dep': 'file:../../vendor/dep' },
      });
      await write(root, 'tsconfig.json', { files: [], references: [{ path: 'packages/db' }] });
      await write(root, 'packages/db/tsconfig.json', {
        compilerOptions: { ...OPTIONS, composite: true },
        include: ['src'],
      });
      await write(
        root,
        'packages/db/src/index.ts',
        "import { n } from '@s/dep';\nexport const one: number = n;\n",
      );
      await vendored('number');
      expect((await step(root)).ok).toBe(true);
      const before = await installDigest(root);
      const lock = await Bun.file(join(root, 'bun.lock')).text();
      await vendored('string');
      expect(await Bun.file(join(root, 'bun.lock')).text()).toBe(lock);
      // The defect, pinned: nothing the compiler compares has moved.
      expect(await raw(root, '-b')).toBe(0);
      expect((await step(root)).ok).toBe(false);
      await vendored('number');
      expect(await installDigest(root)).toBe(before);
    },
    60_000,
  );
});

describe('unit · what counts as another install', () => {
  /** What `onThisInstall` kept: whether the stored result was there when the compiler started. */
  const kept = (root: string): Promise<boolean> =>
    onThisInstall(root, async () => {
      const info = Bun.file(join(root, 'tsconfig.tsbuildinfo'));
      const had = await info.exists();
      await info.write('{}');
      return had;
    });

  test('a result is kept until the lockfile or a link moves, whichever is first', async () => {
    const root = await app('-p');
    await install(root, ['entity']);
    expect([await kept(root), await kept(root)]).toEqual([false, true]);
    // A pull moves the lockfile; the gate runs; then `bun install` moves the links.
    const lock = await Bun.file(join(root, 'bun.lock')).text();
    await write(root, 'bun.lock', `${lock}\n`);
    expect([await kept(root), await kept(root)]).toEqual([false, true]);
    await link(root, 'packages/db/node_modules/@fw/schema', stored('schema', '1.0.0'));
    expect([await kept(root), await kept(root)]).toEqual([false, true]);
    // A dependency of a dependency is in nobody's folder but the store's.
    await write(root, 'node_modules/.bun/deep@2.0.0/node_modules/deep/package.json', {});
    expect([await kept(root), await kept(root)]).toEqual([false, true]);
    // A script, a source and the framework's own cache are no install.
    await write(root, 'package.json', { name: 'app', scripts: {}, workspaces: ['packages/*'] });
    await write(root, 'packages/db/src/more.ts', 'export {};\n');
    await write(root, 'node_modules/.cache/ultimate/a', '');
    expect(await kept(root)).toBe(true);
  });

  // A patch edited and installed again leaves the version, the link and the lockfile as they were.
  test.each([
    ['one that is patched is read', { 'zod@3.0.0': 'patches/zod.patch' }, 'zod', false],
    ['one it links to is not', { 'zod@3.0.0': 'patches/zod.patch' }, 'deep', true],
    ['any other is its version, and costs no run a read', {}, 'zod', true],
  ])('of a package with the same version, %s', async (_, patchedDependencies, changed, same) => {
    const root = await app('-p');
    const packages = { zod: ['zod@3.0.0', '', {}, 'sha512-a'] };
    await write(root, 'bun.lock', { packages, patchedDependencies });
    const inStore = (name: string) => `node_modules/.bun/${name}@3.0.0/node_modules/${name}`;
    const declared = `${inStore(changed)}/index.d.ts`;
    await write(root, `${inStore('zod')}/package.json`, { name: 'zod' });
    await link(root, 'node_modules/.bun/zod@3.0.0/node_modules/deep', inStore('deep'));
    await write(root, declared, 'export declare const z: number;\n');
    expect([await kept(root), await kept(root)]).toEqual([false, true]);
    await write(root, declared, 'export declare const z: string;\n');
    expect(await kept(root)).toBe(same);
  });

  test('a patched package that several packages ask for is read once', async () => {
    const root = await app('-p');
    const zod = ['zod@3.0.0', '', {}, 'sha512-a'];
    const packages = { zod, 'form/zod': zod, '@fw/schema/zod': zod };
    await write(root, 'bun.lock', {
      packages,
      patchedDependencies: { 'zod@3.0.0': 'patches/zod.patch' },
    });
    await write(root, 'node_modules/.bun/zod@3.0.0/node_modules/zod/index.d.ts', 'export {};\n');
    using scans = spyOn(Bun.Glob.prototype, 'scan');
    await installDigest(root);
    const read = scans.mock.calls.filter(([options]) =>
      JSON.stringify(options).includes('.bun/zod@3.0.0'),
    );
    expect(read).toHaveLength(1);
  });

  test('a result no run here vouched for is not trusted', async () => {
    const root = await app('-p');
    await install(root, ['entity']);
    await write(root, 'tsconfig.tsbuildinfo', '{}');
    expect(await kept(root)).toBe(false);
  });

  test('a run that dies before its end leaves nothing vouched for', async () => {
    const root = await app('-p');
    await install(root, ['entity']);
    await kept(root);
    const before = await installDigest(root);
    await install(root, ['entity', 'schema']);
    const killed = new RangeError('killed');
    const died = onThisInstall(root, async () => {
      await write(root, 'tsconfig.tsbuildinfo', '{}');
      return Promise.reject(killed);
    });
    expect(await died.catch((error: unknown) => error)).toBe(killed);
    // Back to the first install: its stamp must not speak for what the second one stored.
    await install(root, ['entity']);
    expect(await installDigest(root)).toBe(before);
    expect(await kept(root)).toBe(false);
  });

  test('a project that stores nothing has nothing written beside it', async () => {
    const root = await app('-p');
    await install(root, ['entity']);
    await onThisInstall(root, async () => undefined);
    expect(await Bun.file(join(root, TYPECHECK_INSTALL_FILE)).exists()).toBe(false);
  });
});
