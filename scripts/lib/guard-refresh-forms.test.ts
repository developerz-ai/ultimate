// A released guard form, once recorded, is never dropped by a later `--write`. A tag's templates are
// re-read against the WORKING TREE's `@ultimat3/*` (the workspace links), so a rule that embeds a
// framework value (`undeclared-env` writes core's `FRAMEWORK_ENV` into its text) re-hashes every past
// tag under today's value — and the hash an app's unedited copy actually carries was erased.

import { describe, expect, test } from 'bun:test';
// why: Bun has no temp-directory, directory-listing or recursive-remove API.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir or path-join primitive.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardFormHash } from '../../packages/cli/src/guards-vendored';
import { ENTRY, SCRATCH } from './guard-refresh-archive';
import { releasedForms, withRecorded } from './guard-refresh-forms';
import { git } from './release-due-git';

test('concurrent releasedForms runs keep independent extracted trees', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-guard-forms-'));
  const slot = `guard-refresh-${root}`;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let imports = 0;
  Reflect.set(globalThis, slot, async () => {
    imports += 1;
    if (imports === 1) {
      entered.resolve();
      await release.promise;
    }
  });
  const rule = 'export const guard = {};';
  const fixture = `
import { readFile } from 'node:fs/promises';
if (import.meta.dir.includes('node_modules')) {
  await Reflect.get(globalThis, ${JSON.stringify(slot)})();
  await readFile(import.meta.path);
}
export const scaffoldGuardFiles = () => [
  { path: 'guards/raw-fetch.ts', contents: ${JSON.stringify(rule)} },
  { path: 'guards/raw-fetch.test.ts', contents: 'test bytes' },
];
`;
  let first: ReturnType<typeof releasedForms> | undefined;
  try {
    await Bun.write(join(root, ENTRY), fixture);
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'fixture',
      ],
      ['update-ref', 'refs/tags/v1.0.0', 'HEAD'],
    ]) {
      const result = await git(args, root);
      expect(result.ok, result.output).toBe(true);
    }
    first = releasedForms(root);
    await entered.promise;
    // Finish the second refresh while the first still needs its archived source file.
    const second = await releasedForms(root);
    release.resolve();
    const expected = {
      forms: { 'raw-fetch': new Map([[guardFormHash(rule), 'error' as const]]) },
      tests: { 'raw-fetch': new Set([guardFormHash('test bytes')]) },
    };
    expect(await first).toEqual(expected);
    expect(second).toEqual(expected);
    expect(imports).toBe(2);
    // The folder itself is read: a glob answers files alone, and would not see one left empty.
    expect(await readdir(join(root, SCRATCH))).toEqual([]);
  } finally {
    release.resolve();
    await first?.catch(() => undefined);
    Reflect.deleteProperty(globalThis, slot);
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

describe('unit · guard-refresh-forms keeps every recorded form', () => {
  test('a recorded hash the regeneration no longer produces stays, with its severity', () => {
    const forms = { 'undeclared-env': new Map([['new', 'error' as const]]) };
    const tests = { 'undeclared-env': new Set(['t-new']) };
    const merged = withRecorded(
      { forms, tests },
      { 'undeclared-env': [['old', 'warning']] },
      { 'undeclared-env': ['t-old'] },
    );
    expect([...(merged.forms['undeclared-env'] ?? [])].sort()).toEqual([
      ['new', 'error'],
      ['old', 'warning'],
    ]);
    expect([...(merged.tests['undeclared-env'] ?? [])].sort()).toEqual(['t-new', 't-old']);
  });

  test('a hash both hold keeps the regenerated severity', () => {
    const merged = withRecorded(
      { forms: { a: new Map([['h', 'error' as const]]) }, tests: {} },
      { a: [['h', 'warning']] },
      {},
    );
    expect([...(merged.forms['a'] ?? [])]).toEqual([['h', 'error']]);
  });

  test('a guard no longer shipped is not carried: the table is per shipped guard', () => {
    const merged = withRecorded({ forms: {}, tests: {} }, { gone: [['h', 'error']] }, {});
    expect(merged.forms).toEqual({});
  });
});
