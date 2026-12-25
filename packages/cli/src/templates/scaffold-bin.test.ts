// The script a scaffolded app runs through `bun run setup`, held to its one promise: the same
// behaviour on every OS, which means no shell anywhere in it. The gate has no script of its own:
// `x verify` builds what `budgets` weighs, so a `bin/check` would be a second name for it. Each is EXECUTED here against a
// stand-in `x` that records its argv, so a dropped step, a lost `--json` or a swallowed exit code
// is a failing assertion rather than something a newcomer meets on PowerShell.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun has no temp-directory or recursive-remove native; each case writes a throwaway app.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive, and the scripts are spawned by their joined path.
import { join } from 'node:path';
import { names } from './naming';
import { BIN_SCRIPTS, binFiles } from './scaffold-bin';
import { repoFiles } from './scaffold-repo';

const source = (path: string): string => {
  const file = binFiles().find((entry) => entry.path === path);
  if (file === undefined) return expect.unreachable(`binFiles() writes no ${path}`);
  return typeof file.contents === 'string'
    ? file.contents
    : expect.unreachable(`${path} is bytes, not text`);
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * An app root with the bin scripts, a `package.json` with no dependencies (so the real `bun install`
 * resolves nothing and touches no network) and a stand-in `node_modules/.bin/x` that appends its argv to
 * `x.log` — exiting with `X_EXIT` when its first argument is `X_FAIL_ON`.
 */
const appRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'scaffold-bin-'));
  dirs.push(root);
  for (const file of binFiles()) {
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(root, file.path), file.contents);
  }
  // `postinstall` is the observable proof the real `bun install` ran from the app root.
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'bin-probe',
      private: true,
      scripts: { postinstall: 'echo installed > installed.txt' },
    }),
  );
  const bin = join(root, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'x'),
    [
      '#!/usr/bin/env bun',
      "import { appendFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      `appendFileSync(${JSON.stringify(join(root, 'x.log'))}, args.join(' ') + '\\n');`,
      "if (args[0] === process.env.X_FAIL_ON) process.exit(Number(process.env.X_EXIT ?? '1'));",
    ].join('\n'),
  );
  chmodSync(join(bin, 'x'), 0o755);
  return root;
};

/**
 * One bin script's deadline. A script spawns `bun` for itself and once per `x` call it makes, so on a
 * loaded runner one test outlives bun's default 5 s — the deadline below fired second, the test's
 * own first (seen in CI, `--json reaches BOTH halves`). The test budget is DERIVED from it.
 */
const SCRIPT_DEADLINE_MS = 30_000;
setDefaultTimeout(SCRIPT_DEADLINE_MS + 5_000);

const runScript = (
  root: string,
  path: string,
  args: readonly string[] = [],
  env: Record<string, string> = {},
): { readonly code: number; readonly calls: readonly string[] } => {
  const run = Bun.spawnSync([process.execPath, join(root, path), ...args], {
    cwd: tmpdir(),
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
    // A bin script runs a stand-in `x` and exits; one that hangs fails the test instead of the run.
    timeout: SCRIPT_DEADLINE_MS,
  });
  const log = join(root, 'x.log');
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  return { code: run.exitCode ?? -1, calls };
};

describe('unit · the bin scripts are TypeScript, never shell', () => {
  test('exactly the one file package.json runs, with no shebang and no shell syntax', () => {
    expect(binFiles().map((file) => file.path)).toEqual([BIN_SCRIPTS.setup]);
    for (const path of Object.values(BIN_SCRIPTS)) {
      const text = source(path);
      expect({ path, shebang: text.startsWith('#!') }).toEqual({ path, shebang: false });
      for (const bashism of ['set -e', '$(', '"$@"', '/dev/null', 'exec ', '#!/usr/bin/env bash']) {
        expect({ path, bashism, found: text.includes(bashism) }).toEqual({
          path,
          bashism,
          found: false,
        });
      }
    }
  });
});

describe.skipIf(process.platform === 'win32')('unit · bin/setup.ts, executed', () => {
  test('installs, writes the per-box env file, generates, migrates, seeds, writes the manifest', () => {
    const root = appRoot();
    const run = runScript(root, BIN_SCRIPTS.setup, ['--yes']);
    expect(run.code).toBe(0);
    expect(existsSync(join(root, 'installed.txt'))).toBe(true);
    expect(Bun.file(join(root, '.env.development.local')).size).toBeGreaterThan(0);
    expect(run.calls).toEqual([
      'merge-driver install',
      'db gen initial',
      'db migrate --yes',
      'db seed',
      'manifest',
    ]);
  });

  test('idempotent: an existing migration and env file are left alone', () => {
    const root = appRoot();
    mkdirSync(join(root, 'packages', 'db', 'migrations'), { recursive: true });
    writeFileSync(join(root, 'packages', 'db', 'migrations', '0001_initial.sql'), 'select 1;\n');
    writeFileSync(join(root, '.env.development.local'), 'SECRET=mine\n');
    const run = runScript(root, BIN_SCRIPTS.setup);
    expect(run.code).toBe(0);
    expect(run.calls).toEqual(['merge-driver install', 'db migrate', 'db seed', 'manifest']);
    expect(readFileSync(join(root, '.env.development.local'), 'utf8')).toBe('SECRET=mine\n');
  });

  /** An app whose lock was written before its last dependency edit: a local package, so no network. */
  const staleLock = (): { readonly root: string; readonly lock: string } => {
    const root = appRoot();
    const manifest = (dependencies: Record<string, string>): void =>
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'bin-probe', private: true, dependencies }),
      );
    for (const name of ['one', 'two']) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    }
    manifest({ one: 'file:./one' });
    const installed = Bun.spawnSync([process.execPath, 'install'], { cwd: root, timeout: 60_000 });
    expect(installed.exitCode).toBe(0);
    manifest({ one: 'file:./one', two: 'file:./two' });
    return { root, lock: readFileSync(join(root, 'bun.lock'), 'utf8') };
  };

  // Bun 1.5.0 rewrites a stale lockfile and exits 0 with CI=true: the gate was green on a tree whose
  // image build (`--frozen-lockfile`) then refused it, on the default branch.
  test('on CI a stale lockfile stops setup, and is not rewritten', () => {
    for (const CI of ['true', '1']) {
      const { root, lock } = staleLock();
      const run = runScript(root, BIN_SCRIPTS.setup, [], { CI });
      expect(run.code).not.toBe(0);
      expect(run.calls).toEqual([]);
      expect(readFileSync(join(root, 'bun.lock'), 'utf8')).toBe(lock);
    }
  });

  test('on a laptop the same edit is the work in progress: installed, and the lock follows it', () => {
    for (const CI of ['', 'false', '0']) {
      const { root } = staleLock();
      expect(runScript(root, BIN_SCRIPTS.setup, [], { CI }).code).toBe(0);
      expect(readFileSync(join(root, 'bun.lock'), 'utf8')).toContain('two');
    }
  });

  // `x new` writes no lockfile: the first `bun run setup` makes it, wherever it runs.
  test('with no lockfile yet, setup installs on CI too', () => {
    const root = appRoot();
    expect(existsSync(join(root, 'bun.lock'))).toBe(false);
    expect(runScript(root, BIN_SCRIPTS.setup, [], { CI: 'true' }).code).toBe(0);
    expect(existsSync(join(root, 'installed.txt'))).toBe(true);
  });

  // The two scripts the README names next. Skip setup and each was `x: command not found`: true, and
  // no help to someone who has never heard of `x`.
  describe('before setup, bun run dev and bun run verify name it', () => {
    /** `appRoot()` with the `scripts` block `x new` writes, and `bun run <script>` in it. */
    const scaffolded = (): string => {
      const root = appRoot();
      const manifest = repoFiles(names('demo-app'), '1.0.0', true).find(
        (file) => file.path === 'package.json',
      );
      const { scripts } = JSON.parse(String(manifest?.contents)) as { readonly scripts: object };
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo-app', scripts }));
      return root;
    };
    const bunRun = (root: string, ...argv: readonly string[]) => {
      const run = Bun.spawnSync([process.execPath, 'run', ...argv], {
        cwd: root,
        // Without the `.bin` directories this suite's own `bun run` put on the path: a fresh shell.
        env: {
          ...process.env,
          PATH: (process.env['PATH'] ?? '')
            .split(':')
            .filter((dir) => !dir.includes('node_modules'))
            .join(':'),
        },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: SCRIPT_DEADLINE_MS,
      });
      return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
    };

    test.each(['dev', 'verify'])('bun run %s with nothing installed', (script) => {
      const root = scaffolded();
      rmSync(join(root, 'node_modules'), { recursive: true });
      const run = bunRun(root, script);
      expect(run.code).toBe(1);
      expect(run.err).toContain('fix:   bun run setup');
      expect(run.err).not.toContain('command not found');
    });

    test.each(['dev', 'verify'])(
      'bun run %s once installed runs x, its stdout untouched',
      (script) => {
        const root = scaffolded();
        const run = bunRun(root, script, '--json');
        expect(run).toMatchObject({ code: 0, out: '' });
        expect(readFileSync(join(root, 'x.log'), 'utf8')).toBe(`${script} --json\n`);
      },
    );

    // An app inside a larger install has its CLI in a parent's node_modules, where `bun run` finds it.
    test('an install that sits in a parent directory is an install', () => {
      const root = scaffolded();
      const nested = join(root, 'inner');
      mkdirSync(join(nested, 'bin'), { recursive: true });
      writeFileSync(join(nested, 'package.json'), readFileSync(join(root, 'package.json')));
      writeFileSync(join(nested, BIN_SCRIPTS.setup), source(BIN_SCRIPTS.setup));
      expect(bunRun(nested, 'dev').code).toBe(0);
    });
  });

  test('a red step stops setup with its exit code', () => {
    const root = appRoot();
    const run = runScript(root, BIN_SCRIPTS.setup, [], { X_FAIL_ON: 'db', X_EXIT: '5' });
    expect(run.code).toBe(5);
    expect(run.calls).toEqual(['merge-driver install', 'db gen initial']);
  });
});
