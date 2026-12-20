// The hook `x new` writes, run the way Claude Code runs it: in an app directory holding the
// scaffold's own `biome.json`, the PostToolUse JSON on stdin and no `$CLAUDE_FILE_PATHS`. It must
// format the edited file, say what biome cannot fix, and pass the app's own lint itself.

import { afterEach, describe, expect, test } from 'bun:test';
// why: a link to this checkout's biome; Bun has no symlink or recursive-mkdir primitive.
import { mkdirSync, symlinkSync } from 'node:fs';
import { TEMP_TREE_GIT_ENV, tempTrees } from '@ultimat3/testing';
import type { GeneratedFile } from './naming';
import { names } from './naming';
import { claudeFiles } from './scaffold-claude';
import { HOOK_PATH } from './scaffold-claude-hook';
import { repoFiles } from './scaffold-repo';

const BIOME = `${import.meta.dir}/../../../../node_modules/.bin/biome`;
const app = names('ledger-demo');
/** One owner for every app directory: each is removed after the git that ran in it. */
const trees = tempTrees();

const contentsOf = (files: readonly GeneratedFile[], path: string): string =>
  String(files.find((file) => file.path === path)?.contents ?? '');

/** An app root with the scaffold's biome.json, its hook, and — unless `installed: false` — biome. */
async function appDir(installed = true): Promise<string> {
  const root = trees.make('scaffold-hook-');
  if (installed) {
    mkdirSync(`${root}/node_modules/.bin`, { recursive: true });
    symlinkSync(BIOME, `${root}/node_modules/.bin/biome`);
  }
  const repo = repoFiles(app, '0.0.0', false);
  for (const path of ['biome.json', '.gitignore'])
    await Bun.write(`${root}/${path}`, contentsOf(repo, path));
  Bun.spawnSync(['git', 'init', '-q'], {
    cwd: root,
    env: { ...Bun.env, ...TEMP_TREE_GIT_ENV },
    timeout: 30_000,
  });
  await Bun.write(`${root}/${HOOK_PATH}`, contentsOf(claudeFiles(app), HOOK_PATH));
  return root;
}

function hook(root: string, file: string): { readonly code: number; readonly stderr: string } {
  const env: Record<string, string | undefined> = { ...Bun.env, CLAUDE_PROJECT_DIR: root };
  delete env['CLAUDE_FILE_PATHS'];
  const proc = Bun.spawnSync(['bun', `${root}/${HOOK_PATH}`], {
    cwd: root,
    timeout: 30_000,
    env,
    stdin: new TextEncoder().encode(
      JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file } }),
    ),
  });
  return { code: proc.exitCode ?? -1, stderr: proc.stderr.toString() };
}

afterEach(() => trees.dispose());

describe('unit · the scaffolded format hook', () => {
  test('formats the file named on stdin, in place', async () => {
    const root = await appDir();
    await Bun.write(`${root}/a.ts`, 'export const a = "x"\n');
    expect(hook(root, `${root}/a.ts`).code).toBe(0);
    expect(await Bun.file(`${root}/a.ts`).text()).toBe("export const a = 'x';\n");
  });

  test('what biome cannot fix is said back, exit 2, with the re-check command', async () => {
    const root = await appDir();
    await Bun.write(`${root}/b.ts`, 'export default function f() {}\n');
    const { code, stderr } = hook(root, `${root}/b.ts`);
    expect(code).toBe(2);
    expect(stderr).toContain('noDefaultExport');
    expect(stderr).toContain(`bunx @biomejs/biome check --write ${root}/b.ts`);
  });

  // `bunx biome` on a checkout with no install fetched the unrelated npm package `biome` and ran
  // it on every edit. The hook runs the app's own binary or nothing, and never asks the network.
  test('with no biome installed it runs nothing, changes nothing and names the install', async () => {
    const root = await appDir(false);
    await Bun.write(`${root}/a.ts`, 'export const a = "x"\n');
    const { code, stderr } = hook(root, `${root}/a.ts`);
    expect({ code, stderr: stderr.trim() }).toEqual({
      code: 0,
      stderr:
        'format-edited: no node_modules/.bin/biome in this app, nothing formatted — bun install',
    });
    expect(await Bun.file(`${root}/a.ts`).text()).toBe('export const a = "x"\n');
    expect(contentsOf(claudeFiles(app), HOOK_PATH)).not.toContain("'bunx'");
  });

  test("the hook itself is clean under the app's own biome.json", async () => {
    const root = await appDir();
    const proc = Bun.spawnSync([BIOME, 'check', HOOK_PATH], { cwd: root, timeout: 30_000 });
    expect({ code: proc.exitCode, out: proc.stdout.toString() }).toEqual({
      code: 0,
      out: expect.any(String),
    });
  });
});
