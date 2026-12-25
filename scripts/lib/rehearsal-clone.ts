// An app under rehearsal, cloned: its committed HEAD copied into a scratch directory that shares
// nothing with the checkout it came from. Every git run here reads that checkout and writes only the
// clone, whose push URL answers nothing and which holds no `.env` with a value in it.

// why: Bun has no recursive copy, existence check or remove; the clone is managed here.
import { cpSync, existsSync, rmSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { basename, join } from 'node:path';
import { quoteArg } from '../../packages/cli/src/shell-quote';
import { singleLine } from '../../packages/core/src/error-render';
import { isJsonObject } from '../../packages/core/src/json-object';
import { TEMP_TREE_GIT_ENV } from '../../packages/testing/src/temp-tree';
import { LONG_RUN_TIMEOUT_MS, run } from './run';
import { ScriptError } from './script-error';

export type Env = Readonly<Record<string, string | undefined>>;

/** Where an `--app` lives: its repository, its path inside it, and the commit rehearsed. */
export interface AppSource {
  readonly dir: string;
  readonly top: string;
  /** `/`-ended path of the app inside its repository; empty at the root. */
  readonly prefix: string;
  readonly commit: string;
}

/** A push from the clone goes nowhere: git has no helper for the scheme and says so. */
export const NO_PUSH = 'rehearsal://push-is-disabled';

/** Every `package.json` under the directory git runs in. */
const MANIFESTS = ':(glob)**/package.json';

/** Hooks belong to the author's commits, and the clone's own `git commit` is not one. */
const GIT = ['git', '-c', 'core.hooksPath=/dev/null'];

const gitEnv = (env: Env): Env => ({ ...env, ...TEMP_TREE_GIT_ENV });

const git = (cwd: string, env: Env, ...args: readonly string[]) =>
  run([...GIT, ...args], { cwd, env: gitEnv(env), timeoutMs: LONG_RUN_TIMEOUT_MS });

/**
 * A committed `.env` that holds values rather than names: `.env`, `.env.production`, any `.local`.
 * `.env.example`, `.env.development` and `.env.test` are the committed defaults an app boots from.
 */
export const holdsSecrets = (path: string): boolean =>
  /^\.env(?:\.(?:local|prod|production|staging)|\..+\.local)?$/.test(basename(path));

/** `--app <dir>` as a source, or the sentence that says why it is none. */
export async function appSource(dir: string, env: Env): Promise<AppSource | string> {
  if (!existsSync(dir)) return `${dir} does not exist`;
  const parsed = await git(dir, env, 'rev-parse', '--show-toplevel', '--show-prefix', 'HEAD');
  const [top = '', prefix = '', commit = ''] = parsed.output.split('\n');
  if (!parsed.ok || commit === '') return `${dir} is not in a git repository with a commit`;
  // Any manifest of the app's, not the root's alone: a workspace may hold every pin.
  const pinned = await git(dir, env, 'grep', '-l', '"@ultimat3/', 'HEAD', '--', MANIFESTS);
  if (!pinned.ok) return `${dir} commits no package.json with an @ultimat3/* dependency`;
  return { dir, top, prefix, commit };
}

/** The end of what a command printed, where it says why, on the one line a cause has. */
const lastSaid = (output: string): string => singleLine(output.trim().slice(-600));

const must = (ok: boolean, app: string, what: string, output: string): void => {
  if (ok) return;
  throw new ScriptError({
    code: 'X_REHEARSAL_UNBUILT',
    cause: `${app}: ${what}: ${lastSaid(output)}`,
    fix: `git -C ${quoteArg(app)} fsck   # the clone reads this checkout's objects`,
  });
};

/** Commits whatever the clone holds, so `x upgrade` finds a clean tree; a no-op on a clean one. */
export async function commitClone(root: string, env: Env, message: string): Promise<boolean> {
  const add = await git(root, env, 'add', '-A');
  const commit = await git(root, env, 'commit', '-q', '--allow-empty', '-m', message);
  return add.ok && commit.ok;
}

/** What an app this framework tracks takes from the root above it, and a scaffolded one holds. */
const BORROWED = ['.gitignore', 'biome.json'];

const devDependencies = (manifest: unknown): Readonly<Record<string, unknown>> =>
  isJsonObject(manifest) && isJsonObject(manifest['devDependencies'])
    ? manifest['devDependencies']
    : {};

/** The app at `from`, copied to `own` with the tools and ignore rules its parent root gave it. */
async function standAlone(from: string, parent: string, own: string): Promise<void> {
  cpSync(from, own, { recursive: true, verbatimSymlinks: true });
  for (const file of BORROWED) {
    if (existsSync(join(parent, file)) && !existsSync(join(own, file))) {
      cpSync(join(parent, file), join(own, file));
    }
  }
  const path = join(own, 'package.json');
  const manifest: unknown = await Bun.file(path).json();
  const tools = devDependencies(await Bun.file(join(parent, 'package.json')).json());
  if (!isJsonObject(manifest)) return;
  // The app's own pin wins, in either table: only a tool it never named is filled in.
  const held = isJsonObject(manifest['dependencies']) ? manifest['dependencies'] : {};
  const lent = Object.entries(tools).filter(([name]) => !(name in held));
  const next = { ...Object.fromEntries(lent), ...devDependencies(manifest) };
  await Bun.write(path, `${JSON.stringify({ ...manifest, devDependencies: next }, null, 2)}\n`);
}

/**
 * Whether `dir` is in the repository at `top`, both as git spells them: on Windows a temp directory
 * has a short name (`RUNNER~1`) and git answers the long one, so a path is never compared with it.
 */
async function sameRepository(top: string, dir: string, env: Env): Promise<boolean> {
  const own = await git(dir, env, 'rev-parse', '--show-toplevel');
  return own.ok && own.output.trim() === top;
}

/**
 * `source` cloned under `into`; answers the app's root there. An app this framework tracks is moved
 * out into a repository of its own first: inside the clone its `@ultimat3/*` pins resolve to the
 * committed packages beside it, never to npm's or to the tarballs under test.
 */
export async function cloneApp(
  source: AppSource,
  into: string,
  framework: string,
  env: Env,
): Promise<string> {
  const clone = join(into, 'clone');
  const cloned = await git(
    into,
    env,
    'clone',
    '--quiet',
    '--no-hardlinks',
    '--no-tags',
    '--single-branch',
    source.top,
    clone,
  );
  must(cloned.ok, source.dir, 'git clone failed', cloned.output);
  let root = join(clone, source.prefix);
  if (source.prefix !== '' && (await sameRepository(source.top, framework, env))) {
    const own = join(into, 'app');
    await standAlone(root, clone, own);
    rmSync(clone, { recursive: true, force: true });
    const init = await git(own, env, 'init', '-q');
    must(init.ok, source.dir, 'git init failed', init.output);
    root = own;
  } else {
    const url = await git(clone, env, 'remote', 'set-url', '--push', 'origin', NO_PUSH);
    must(url.ok, source.dir, 'the push URL could not be disabled', url.output);
  }
  const top = root === join(into, 'app') ? root : clone;
  const tracked = await git(top, env, 'ls-files', '-z', '-co');
  must(tracked.ok, source.dir, 'git ls-files failed', tracked.output);
  for (const path of tracked.output.split('\0').filter(holdsSecrets)) {
    rmSync(join(top, path), { force: true });
  }
  must(
    await commitClone(root, env, 'rehearsal: as committed'),
    source.dir,
    'git commit failed',
    '',
  );
  return root;
}

/**
 * Where the rehearsal of `app` is installed, in order. An app in a folder of the repository cloned at
 * `into/clone`, with a lockfile of its own, may import that repository's scripts, and those what its root
 * installs. One with no lockfile is a workspace of that root, and one install answers for both.
 */
export function installDirs(into: string, app: string): readonly string[] {
  const clone = join(into, 'clone');
  const locked = (dir: string): boolean => existsSync(join(dir, 'bun.lock'));
  return clone !== app && locked(clone) && locked(app) ? [clone, app] : [app];
}

/** A committed app, or the repository root it needs, that `bun install` refused in `cwd`. */
export function installFailed(
  source: AppSource,
  app: string,
  cwd: string,
  output: string,
): ScriptError {
  // Named where the reader has it: the clone is gone by the time this is read.
  const [where, inside] =
    cwd !== app
      ? [source.top, 'at its root']
      : [source.dir, source.prefix === '' ? 'at its root' : `in ${source.prefix}`];
  return new ScriptError({
    code: 'X_REHEARSAL_UNBUILT',
    cause: `${source.dir}: bun install in ${where}, as committed, failed: ${lastSaid(output)}`,
    fix: `bun install --frozen-lockfile   # in a fresh clone of ${source.top}, ${inside}`,
  });
}

export interface FileChange {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
}

/** What the hop wrote since the last commit, lockfile aside, and the patch of `named` files. */
export async function changesIn(
  root: string,
  env: Env,
  named: readonly string[],
): Promise<{ readonly files: readonly FileChange[]; readonly patch: string }> {
  await git(root, env, 'add', '-A');
  const stat = await git(root, env, 'diff', '--cached', '--numstat', '--no-renames', '--relative');
  const files = stat.output
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([, , path]) => path !== undefined && basename(path) !== 'bun.lock')
    .map(([added = '', removed = '', path = '']) => ({
      path,
      added: Number(added) || 0,
      removed: Number(removed) || 0,
    }));
  if (named.length === 0) return { files, patch: '' };
  const patch = await git(root, env, 'diff', '--cached', '--relative', '--', ...named);
  return { files, patch: patch.output };
}
