// A command line that is refused, or that asks for no write, leaves the file it would have written as
// it was. Each script runs over a root of its own whose file is stale: over this checkout's, which is
// what the script renders already, a write that should not have been changes nothing and says nothing.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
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

  // Reading the released forms empties a scratch tree and fills it from every release tag.
  test.each(['guard', 'kit'])(
    '%s-refresh-forms --check --write is refused before its scratch tree is touched',
    async (kind) => {
      const { out, code } = await refusedForms(kind);
      expect([code, out.includes('two different runs')]).toEqual([1, true]);
    },
  );
});

/** The mode is settled above the first line that builds: read off the script, whose scratch is shared. */
const refusedForms = async (kind: string) => {
  const script = `scripts/lib/${kind}-refresh-forms.ts`;
  const { tree, run } = await treeOf(script);
  const main =
    (await Bun.file(join(tree.path, script)).text()).split('if (import.meta.main)')[1] ?? '';
  const settled = main.indexOf('asksToWrite(');
  expect(settled).toBeGreaterThanOrEqual(0);
  expect(settled).toBeLessThan(main.indexOf('releasedForms('));
  return run('--check', '--write');
};
