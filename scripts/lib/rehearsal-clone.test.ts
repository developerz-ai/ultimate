// A rehearsal's two copies, over real git: the app's checkout is read and never written, its clone can
// push nowhere and holds no secret file; the tree under release is packed from what git would add.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no synchronous existence check, link or link read.
import { existsSync, readlinkSync, symlinkSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTree, tempTrees } from '../../packages/testing/src/temp-tree';
import { toPosix } from './posix-path';
import {
  appSource,
  changesIn,
  cloneApp,
  holdsSecrets,
  installDirs,
  installFailed,
  NO_PUSH,
} from './rehearsal-clone';
import { requireDisk, snapshotTree } from './rehearsal-pack';

const trees = tempTrees();
afterAll(() => trees.dispose());

const PINNED = JSON.stringify({ name: 'app', dependencies: { '@ultimat3/core': '33.1.0' } });

/** A git repository holding `files`, one commit. */
async function repo(files: Readonly<Record<string, string>>) {
  const tree = tempTree('rehearsal-app-');
  for (const [path, text] of Object.entries(files)) await Bun.write(join(tree.path, path), text);
  await tree.git(['init', '-q', '-b', 'main']);
  await tree.git(['add', '-A', '-f']);
  await tree.git(['commit', '-q', '-m', 'app']);
  return tree;
}

const sourceOf = async (dir: string) => {
  const source = await appSource(dir, Bun.env);
  if (typeof source === 'string') return expect.unreachable(source);
  return source;
};

describe('the clone', () => {
  test('the committed HEAD, no secret file, no push, and the checkout untouched', async () => {
    await using app = await repo({
      'package.json': PINNED,
      '.env': 'TOKEN=one',
      '.env.production': 'TOKEN=two',
      '.env.example': 'TOKEN=',
    });
    await Bun.write(join(app.path, 'draft.ts'), 'uncommitted');
    const before = (await app.git(['status', '--porcelain'])).stdout;
    const source = await sourceOf(app.path);
    const root = await cloneApp(source, trees.make('rehearsal-into-'), import.meta.dir, Bun.env);

    expect(
      ['.env', '.env.production', 'draft.ts'].filter((f) => existsSync(join(root, f))),
    ).toEqual([]);
    expect(existsSync(join(root, '.env.example'))).toBe(true);
    const config = await app.git(['config', 'remote.origin.pushurl'], { cwd: root });
    expect(config.stdout.trim()).toBe(NO_PUSH);
    const push = await app.git(['push', 'origin', 'HEAD:refs/heads/leak'], { cwd: root });
    expect(push.code).not.toBe(0);
    expect((await app.git(['branch', '--list', 'leak'])).stdout).toBe('');
    expect((await app.git(['status', '--porcelain'])).stdout).toBe(before);
    expect(await Bun.file(join(app.path, '.env')).text()).toBe('TOKEN=one');
    // The clone is clean, or `x upgrade` would refuse it.
    expect((await app.git(['status', '--porcelain'], { cwd: root })).stdout).toBe('');
  });

  test('an app this framework tracks leaves the framework`s tree; another repo`s app stays in its own', async () => {
    await using mono = await repo({
      'package.json': '{"devDependencies":{"typescript":"7.0.2","@ultimat3/core":"1.0.0"}}',
      '.gitignore': '.x/\n',
      'apps/one/package.json': PINNED,
    });
    const source = await sourceOf(join(mono.path, 'apps/one'));
    expect(source.prefix).toBe('apps/one/');
    const own = await cloneApp(source, trees.make('rehearsal-own-'), mono.path, Bun.env);
    expect((await mono.git(['rev-parse', '--show-prefix'], { cwd: own })).stdout.trim()).toBe('');
    // What it leaned on the parent root for comes along; what it pins itself is not overridden.
    // Line endings are the checkout's: git on Windows writes CRLF into every clone.
    const ignored = await Bun.file(join(own, '.gitignore')).text();
    expect(ignored.replaceAll('\r\n', '\n')).toBe('.x/\n');
    expect((await Bun.file(join(own, 'package.json')).json()).devDependencies).toEqual({
      typescript: '7.0.2',
    });
    const within = await cloneApp(source, trees.make('rehearsal-in-'), import.meta.dir, Bun.env);
    expect((await mono.git(['rev-parse', '--show-prefix'], { cwd: within })).stdout.trim()).toBe(
      'apps/one/',
    );
  });

  test('an app with a lockfile of its own is installed after the root it sits in, a workspace once', async () => {
    const into = trees.make('rehearsal-installs-');
    const [clone, app] = [join(into, 'clone'), join(into, 'clone/console')];
    await Bun.write(join(clone, 'bun.lock'), '');
    await Bun.write(join(app, 'package.json'), '{}');
    expect(installDirs(into, app)).toEqual([app]);
    await Bun.write(join(app, 'bun.lock'), '');
    expect(installDirs(into, app)).toEqual([clone, app]);
    expect(installDirs(into, clone)).toEqual([clone]);
  });

  test('an install that failed names which of the two it was, in the checkout it came from', () => {
    const source = {
      dir: '/work/mono/console',
      top: '/work/mono',
      prefix: 'console/',
      commit: 'a',
    };
    const said = (cwd: string) => installFailed(source, '/t/clone/console', cwd, 'error: E404');
    const [root, app] = [said('/t/clone'), said('/t/clone/console')];
    expect(root.cause).toBe(
      '/work/mono/console: bun install in /work/mono, as committed, failed: error: E404',
    );
    expect(app.cause).toContain('bun install in /work/mono/console, as committed, failed');
    expect([root.code, app.code]).toEqual(['X_REHEARSAL_UNBUILT', 'X_REHEARSAL_UNBUILT']);
    expect(root.fix).toEndWith('# in a fresh clone of /work/mono, at its root');
    expect(app.fix).toEndWith('# in a fresh clone of /work/mono, in console/');
  });

  test('what bun or git printed over many lines is one line of the cause', async () => {
    const source = { dir: '/work/app', top: '/work/app', prefix: '', commit: 'a' };
    const printed =
      'bun install v1.5.0\n\u001b[31merror\u001b[0m: no version\r\n  fix:   x doctor\n';
    expect(installFailed(source, '/t/clone', '/t/clone', printed).cause).toEndWith(
      String.raw`failed: bun install v1.5.0\n\u001b[31merror\u001b[0m: no version\r\n  fix:   x doctor`,
    );
    const gone = { ...source, top: join(trees.make('rehearsal-gone-'), 'nowhere') };
    const refused = await cloneApp(gone, trees.make('rehearsal-into-'), import.meta.dir, Bun.env)
      .then(() => expect.unreachable('cloned a directory that is not there'))
      .catch((error: { cause: string }) => error);
    expect(refused.cause).toContain('git clone failed: ');
    expect(refused.cause).not.toContain('\n');
  });

  test('a directory with nothing to upgrade is said so before anything is cloned', async () => {
    await using plain = await repo({ 'package.json': '{"name":"plain"}' });
    expect(await appSource(plain.path, Bun.env)).toContain('no package.json with an @ultimat3/*');
    expect(await appSource(join(plain.path, 'gone'), Bun.env)).toContain('does not exist');
    expect(await appSource(trees.make('rehearsal-nogit-'), Bun.env)).toContain('git repository');
  });

  test('the committed defaults an app boots from are not secret files', () => {
    const names = ['.env', '.env.local', '.env.production', '.env.test.local', 'apps/web/.env'];
    expect(names.every(holdsSecrets)).toBe(true);
    expect(['.env.example', '.env.development', '.env.test', 'env.ts'].some(holdsSecrets)).toBe(
      false,
    );
  });

  test('what the hop wrote, lockfile aside, and the patch of the codemods` files alone', async () => {
    await using app = await repo({ 'package.json': PINNED, 'bun.lock': '1\n', 'a.ts': 'old\n' });
    await Bun.write(join(app.path, 'package.json'), PINNED.replace('33.1.0', '33.2.0'));
    await Bun.write(join(app.path, 'bun.lock'), '2\n');
    await Bun.write(join(app.path, 'a.ts'), 'new\n');
    await Bun.write(join(app.path, 'guards/b.ts'), 'added\n');
    const { files, patch } = await changesIn(app.path, Bun.env, ['a.ts']);
    expect(files.map((file) => file.path)).toEqual(['a.ts', 'guards/b.ts', 'package.json']);
    expect(patch).toContain('+new');
    expect(patch).not.toContain('33.2.0');
  });
});

describe('the tree as a release would pack it', () => {
  test('uncommitted work is in, ignored files and deleted ones are out, a link stays a link', async () => {
    await using tree = await repo({
      '.gitignore': '*.log\n',
      'packages/a/src/index.ts': 'committed\n',
      'packages/a/src/gone.ts': 'x\n',
      'docs/page.md': 'x\n',
    });
    await Bun.write(join(tree.path, 'packages/a/src/index.ts'), 'edited\n');
    await Bun.write(join(tree.path, 'packages/a/src/new.ts'), 'new\n');
    await Bun.write(join(tree.path, 'packages/a/src/stray.log'), 'x\n');
    symlinkSync('src/index.ts', join(tree.path, 'packages/a/link.ts'));
    await Bun.file(join(tree.path, 'packages/a/src/gone.ts')).delete();
    const into = trees.make('rehearsal-snap-');
    await snapshotTree(tree.path, into);
    expect(
      (await Array.fromAsync(new Bun.Glob('**/*').scan({ cwd: into, dot: true })))
        .map(toPosix)
        .sort(),
    ).toEqual(['packages/a/src/index.ts', 'packages/a/src/new.ts']);
    expect(await Bun.file(join(into, 'packages/a/src/index.ts')).text()).toBe('edited\n');
    expect(toPosix(readlinkSync(join(into, 'packages/a/link.ts')))).toBe('src/index.ts');
  });

  test('a full disk is refused before anything is written', () => {
    expect(() => requireDisk('/scratch', 2)).toThrow(
      expect.objectContaining({ code: 'X_REHEARSAL_UNBUILT' }),
    );
    expect(() => requireDisk('/scratch', 500)).not.toThrow();
  });
});
