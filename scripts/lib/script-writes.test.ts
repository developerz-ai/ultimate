// A command line that is refused, or that asks for no write, leaves the file it would have written as
// it was. Each script runs over a root of its own whose file is stale: over this checkout's, which is
// what the script renders already, a write that should not have been changes nothing and says nothing.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun has no directory-existence check or directory metadata APIs.
import { existsSync } from 'node:fs';
import { readdir, realpath, stat, utimes } from 'node:fs/promises';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { SCRATCH as GUARD_SCRATCH } from './guard-refresh-archive';
import { FORMS_FILE as GUARD_FORMS } from './guard-refresh-forms';
import { FORMS_FILE as KIT_FORMS, SCRATCH as KIT_SCRATCH } from './kit-refresh-forms';
import { REPO_SCAN_TIMEOUT_MS } from './run';
import type { ScriptTree } from './script-tree-fixture';
import { scriptTree } from './script-tree-fixture';

// Copies the scripts and spawns them, so it runs on the repo-scan backstop.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const made: ScriptTree[] = [];
afterAll(async () => {
  for (const { tree } of made.splice(0)) await tree.dispose();
});
const treeOf = async (script: string): Promise<ScriptTree> => {
  const own = await scriptTree(script);
  made.push(own);
  return own;
};

describe('live process · nothing is written by a run that asked for two things, or for none', () => {
  test('production-apps --check --write leaves a stale page as it was', async () => {
    const { tree, run } = await treeOf('scripts/production-apps.ts');
    const stale =
      '# x\n\n<!-- generated: production-apps — bun run scripts/production-apps.ts --write -->\nold\n<!-- end generated -->\n';
    const pages = ['README.md', 'wiki/FAQ.md', 'wiki/Compared.md'];
    for (const page of pages) await Bun.write(join(tree.path, page), stale);
    const both = await run('--check', '--write');
    expect([both.code, both.out.includes('two different runs')]).toEqual([1, true]);
    for (const page of pages) expect(await Bun.file(join(tree.path, page)).text()).toBe(stale);
    // The control: what it would have written.
    expect((await run('--write')).code).toBe(0);
    expect(await Bun.file(join(tree.path, 'README.md')).text()).not.toBe(stale);
  });

  test('ci-gate-matrix writes its rows with --write, and only then', async () => {
    const { tree, run } = await treeOf('scripts/ci-gate-matrix.ts');
    const path = join(tree.path, '.github/workflows/ci.yml');
    const stale = 'include:\n  # gate-matrix:begin\n  - part: old\n  # gate-matrix:end\n';
    await Bun.write(path, stale);
    for (const argv of [[], ['--write=true'], ['--dry-run']]) {
      await run(...argv, '--json');
      expect(await Bun.file(path).text(), argv.join(' ')).toBe(stale);
    }
    expect((await run('--write', '--json')).code).toBe(0);
    expect(await Bun.file(path).text()).not.toContain('part: old');
  });

  // Reading the released forms fills a scratch folder from every release tag, and clears up after.
  test.each([
    ['guard', GUARD_SCRATCH],
    ['kit', KIT_SCRATCH],
  ])(
    '%s-refresh-forms --check --write is refused before its scratch folder is touched',
    async (kind, scratch) => {
      const { tree, run } = await treeOf(`scripts/lib/${kind}-refresh-forms.ts`);
      // The fixture's own, asked before it is written to: a regression works in this folder.
      const home = await realpath(join(tree.path, 'packages/cli/node_modules'));
      expect(home).toStartWith(await realpath(tree.path));
      const folder = join(tree.path, scratch);
      await Bun.write(join(folder, 'kept.txt'), 'mine');
      const changed = async () => (await stat(folder).catch(() => undefined))?.mtimeMs;
      // Long ago, so that no two writes fall into one tick of the file system's clock.
      await utimes(folder, 1, 1);
      const before = await changed();
      expect(before).toBe(1_000);
      const { code, out } = await run('--check', '--write');
      expect([code, out.includes('two different runs')]).toEqual([1, true]);
      expect(await changed()).toBe(before);
      // The control: the run that was not refused works in it, or removes it.
      await run('--check');
      expect(await changed()).not.toBe(before);
    },
  );

  test('guard-refresh-forms writes only its table and only on bare --write', async () => {
    const { tree, run } = await treeOf('scripts/lib/guard-refresh-forms.ts');
    const own = await realpath(tree.path);
    expect(await realpath(join(tree.path, 'packages/cli/node_modules'))).toStartWith(own);
    const path = join(tree.path, GUARD_FORMS);
    expect(await realpath(path)).toStartWith(own);
    const kitPath = join(tree.path, KIT_FORMS);
    expect(await realpath(kitPath)).toStartWith(own);
    const kit = Bun.file(kitPath);
    const kitBefore = await kit.text();
    const stale = `${await Bun.file(path).text()}// deliberately stale\n`;
    await Bun.write(path, stale);

    const scratch = join(tree.path, GUARD_SCRATCH);
    expect(existsSync(scratch)).toBe(false);
    for (const [argv, message] of [
      [['--check', '--write'], 'two different runs'],
      [['--write=true'], 'boolean flag'],
    ] as const) {
      const refused = await run(...argv);
      expect(refused.code, refused.out).toBe(1);
      expect(refused.out).toContain(message);
      expect(existsSync(scratch)).toBe(false);
      expect(await Bun.file(path).text()).toBe(stale);
    }

    const sentinel = join(scratch, 'kept.txt');
    await Bun.write(sentinel, 'mine');
    for (const argv of [[], ['--check']]) {
      const checked = await run(...argv);
      expect(checked.code, checked.out).toBe(1);
      expect(checked.out).toContain('is stale');
      expect(await Bun.file(path).text()).toBe(stale);
      expect(await readdir(scratch)).toEqual(['kept.txt']);
      expect(await Bun.file(sentinel).text()).toBe('mine');
      expect(await kit.text()).toBe(kitBefore);
    }
    const written = await run('--write');
    expect(written.code, written.out).toBe(0);
    expect(await Bun.file(path).text()).not.toContain('// deliberately stale');
    expect(await readdir(scratch)).toEqual(['kept.txt']);
    expect(await Bun.file(sentinel).text()).toBe('mine');
    expect(await kit.text()).toBe(kitBefore);
  });

  test('what a script writes in packages/ is the root it runs over, never the checkout', async () => {
    const { tree } = await treeOf('scripts/lib/kit-refresh-forms.ts');
    const own = await realpath(tree.path);
    for (const file of [GUARD_FORMS, KIT_FORMS])
      expect(await realpath(join(tree.path, file)), file).toStartWith(own);
  });
});
