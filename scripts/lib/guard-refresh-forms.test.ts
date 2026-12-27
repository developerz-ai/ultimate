// Refresh records current guard bytes without dropping historical fingerprints. Older templates can
// re-hash differently against today's workspace links, but untouched app copies keep their bytes.

import { describe, expect, mock, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import type { GuardSources } from '../../packages/cli/src/guard-sources';
import { guardSources } from '../../packages/cli/src/guard-sources';
import type { Guard } from '../../packages/cli/src/guards';
import { guardFormHash } from '../../packages/cli/src/guards-vendored';
import {
  RELEASED_GUARD_FORMS,
  RELEASED_GUARD_TEST_FORMS,
} from '../../packages/cli/src/templates/guard-released-forms';
import {
  shippedGuardSource,
  shippedGuardTest,
} from '../../packages/cli/src/templates/scaffold-guards';
import { tempTree } from '../../packages/testing/src/temp-tree';
import { ENTRY, SCRATCH } from './guard-refresh-archive';
import { FORMS_FILE, renderForms, withRecorded } from './guard-refresh-forms';
import { REPO_SCAN_TIMEOUT_MS } from './run';
import { scriptTree } from './script-tree-fixture';

type FormsModule = typeof import('../../packages/cli/src/templates/guard-released-forms');

test('the committed table records the emitted raw-length rule and test', () => {
  const source = shippedGuardSource('raw-length');
  const companion = shippedGuardTest('raw-length');
  if (source === undefined || companion === undefined)
    return expect.unreachable('raw-length rule or test is not shipped');
  expect(RELEASED_GUARD_FORMS['raw-length']).toContainEqual([guardFormHash(source), 'error']);
  expect(RELEASED_GUARD_TEST_FORMS['raw-length']).toContain(guardFormHash(companion));
});

test(
  'refresh records both emitted files and retains history',
  async () => {
    const { tree, run } = await scriptTree('scripts/lib/guard-refresh-forms.ts');
    await using owned = tree;
    const name = 'raw-length';
    const source = shippedGuardSource(name);
    const companion = shippedGuardTest(name);
    if (source === undefined || companion === undefined)
      return expect.unreachable('raw-length rule or test is not shipped');

    const path = join(owned.path, FORMS_FILE);
    const old = guardFormHash('old rule bytes');
    const oldTest = guardFormHash('old test bytes');
    await Bun.write(
      path,
      renderForms({
        forms: { [name]: new Map([[old, 'warning' as const]]) },
        tests: { [name]: new Set([oldTest]) },
      }),
    );
    const refreshed = await run('--write', '--json');
    expect(refreshed.code, refreshed.out).toBe(0);
    expect(refreshed.out.trim()).toBe(JSON.stringify({ ok: true, file: FORMS_FILE }));
    const { RELEASED_GUARD_FORMS, RELEASED_GUARD_TEST_FORMS } = (await import(path)) as FormsModule;
    expect(RELEASED_GUARD_FORMS[name]).toContainEqual([guardFormHash(source), 'error']);
    expect(RELEASED_GUARD_FORMS[name]).toContainEqual([old, 'warning']);
    expect(RELEASED_GUARD_TEST_FORMS[name]).toContain(guardFormHash(companion));
    expect(RELEASED_GUARD_TEST_FORMS[name]).toContain(oldTest);

    const emitted = join(owned.path, 'guards', `${name}.ts`);
    await Bun.write(emitted, source);
    const { guard } = (await import(emitted)) as { guard: Guard };
    const comment = '// padding: 24px;';
    const sheet = {
      path: 'apps/web/site/page.module.scss',
      text: `.hero {\n  ${comment}\n  padding: tokens.rem(20px) 12px;\n}\n`,
    };
    const sources: GuardSources = {
      files: async (glob) => (glob.endsWith('.scss') ? [sheet] : []),
      compiled: async () => undefined,
    };
    const memo = guardSources(owned.path).memoBlank;
    if (memo === undefined) return expect.unreachable('guardSources has no memoizer');
    const comments = mock((blank: (text: string) => string, text: string) => blank(text));
    const memoBlank = mock<NonNullable<GuardSources['memoBlank']>>((blank, text, key) =>
      memo(key === undefined ? blank : (input) => comments(blank, input), text, key),
    );
    const findings = await guard.check(owned.path, { ...sources, memoBlank });
    expect(comments).toHaveBeenCalledTimes(1);
    expect(memoBlank).toHaveBeenCalledTimes(2);
    expect(memoBlank).toHaveBeenNthCalledWith(
      1,
      expect.any(Function),
      sheet.text,
      'x:two-pass-comments:v1',
    );
    const commentless = sheet.text.replace(comment, ' '.repeat(comment.length));
    expect(memoBlank).toHaveBeenNthCalledWith(2, expect.any(Function), commentless);
    expect(await guard.check(owned.path, { ...sources, memoBlank })).toEqual(findings);
    expect(memoBlank).toHaveBeenCalledTimes(4);
    expect(comments).toHaveBeenCalledTimes(1);
    expect(findings).toEqual(await guard.check(owned.path, sources));
    expect(findings).toEqual([
      expect.objectContaining({
        code: 'X_RAW_LENGTH',
        at: `${sheet.path}:3`,
        fix: `padding: tokens.rem(20px) tokens.space(3) — at ${sheet.path}:3, then: x verify --only boundaries`,
      }),
    ]);
  },
  REPO_SCAN_TIMEOUT_MS,
);

test(
  'two refreshes keep their tagged archives until their own imports finish',
  async () => {
    await using tree = tempTree('guard-forms-');
    const slot = `guard-forms:${tree.path}`;
    const rule = 'export const guard = {};';
    const entry = join(tree.path, ENTRY);
    const fixture = `export const scaffoldGuardFiles = () => [
  { path: 'guards/raw-length.ts', contents: ${JSON.stringify(rule)} },
  { path: 'guards/raw-length.test.ts', contents: 'test bytes' },
];\n`;
    await Bun.write(
      entry,
      `await Reflect.get(globalThis, ${JSON.stringify(slot)})(import.meta.path);\n${fixture}`,
    );
    const commands = [
      ['init', '-q'],
      ['add', '.'],
      ['commit', '-qm', 'fixture'],
      ['tag', '--no-sign', 'v1.0.0'],
    ];
    for (const args of commands) {
      const result = await tree.git(args);
      expect(result.code, result.stderr).toBe(0);
    }
    await Bun.write(entry, 'export const scaffoldGuardFiles = () => [];\n');

    // The parent owns the process and its deadline: a stuck refresh cannot stall teardown.
    const child = tree.spawn(
      [
        process.execPath,
        '-e',
        `
    import { expect } from 'bun:test';
    import { readdir } from 'node:fs/promises';
    import { join } from 'node:path';
    import { releasedForms } from ${JSON.stringify(import.meta.resolve('./guard-refresh-forms'))};
    const root = ${JSON.stringify(tree.path)};
    const slot = ${JSON.stringify(slot)};
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let imports = 0;
    Reflect.set(globalThis, slot, async (path: string) => {
      imports += 1;
      if (imports !== 1) return;
      entered.resolve(path);
      await release.promise;
    });
    const first = releasedForms(root);
    try {
      const path = await Promise.race([
        entered.promise,
        first.then(() => undefined),
      ]);
      if (!path) expect.unreachable('first refresh did not pause in its archive');
      const second = releasedForms(root);
      const expected = {
        forms: { 'raw-length': new Map([[${JSON.stringify(guardFormHash(rule))}, 'error']]) },
        tests: { 'raw-length': new Set([${JSON.stringify(guardFormHash('test bytes'))}]) },
      };
      expect(await second).toEqual(expected);
      expect(await Bun.file(path).exists()).toBe(true);
      release.resolve();
      expect(await first).toEqual(expected);
      expect(imports).toBe(2);
      expect(await readdir(join(root, ${JSON.stringify(SCRATCH)}))).toEqual([]);
    } finally {
      release.resolve();
      Reflect.deleteProperty(globalThis, slot);
    }
    `,
      ],
      { env: tree.gitEnv, timeout: 10_000 },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code, out + err).toBe(0);
  },
  REPO_SCAN_TIMEOUT_MS,
);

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
