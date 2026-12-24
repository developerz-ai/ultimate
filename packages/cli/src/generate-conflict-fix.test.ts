// `X_GENERATE_CONFLICT` on a slice module the author owns. Its fix printed a literal `<name>` — a
// shell redirect when pasted — and offered `x g query … --feature ship` on a slice with no entity,
// which `X_FEATURE_REQUIRED` then refuses. Every other file's was the same run with `--force`, over
// whatever its author had written there. Each printed line is run here, not read.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { REQUIRED_BUN } from './app-root';
import { generate, generateCommand } from './cmd-generate';
import type { CommandContext } from './command';
import { fixProblem } from './error-contract';
import { exec } from './exec';
import { conflictFix } from './generate-conflict-fix';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import { rolesFiles } from './templates/scaffold-roles';

let root = '';

const contextFor = (argv: readonly string[]): CommandContext => ({
  args: parseArgs(argv, SPECS),
  cwd: root,
  runner: exec,
  env: {},
  bunVersion: REQUIRED_BUN,
});

/** The fix line as argv: the command before a `#` comment, `x` dropped, quotes stripped. */
const argvOf = (fix: string): readonly string[] =>
  (fix.split('#')[0] ?? '')
    .trim()
    .split(/\s+/)
    .slice(1)
    .map((word) => word.replace(/^'(.*)'$/, '$1'));

const conflictOf = async (argv: readonly string[]): Promise<string> => {
  const result = await generateCommand.run(contextFor(argv));
  const fix = result.findings?.find((one) => one.code === 'X_GENERATE_CONFLICT')?.fix;
  if (fix === undefined) return expect.unreachable(`${argv.join(' ')} raised no conflict`);
  return fix;
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'x-conflict-fix-'));
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'fixture-app' };\n");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("unit · a conflict on the author's slice module hands back a line that runs", () => {
  test('x g policy on its own set again: a second set that appends, never another kind', async () => {
    // The author's own policy and the scaffold's role map, so the fix's run can grant and be `ok`.
    for (const file of [...rolesFiles(), ...generate({ kind: 'policy', name: 'ship' })]) {
      if (typeof file.contents === 'string') await Bun.write(join(root, file.path), file.contents);
    }
    const fix = await conflictOf(['g', 'policy', 'ship']);
    expect(fix.split('#')[0]).not.toMatch(/<[a-z]/i);
    expect(fix).not.toContain('x g query');
    expect(fix).not.toContain('--force');
    expect(fix).toStartWith('x g policy ship-admin --feature ship');
    const ran = await generateCommand.run(contextFor(argvOf(fix)));
    expect(ran.ok, JSON.stringify(ran.findings)).toBe(true);
  });

  test('a slice holding its entity: x g query is offered, with the caller own name', async () => {
    for (const file of generate({ kind: 'entity', name: 'post' })) {
      if (typeof file.contents === 'string') await Bun.write(join(root, file.path), file.contents);
    }
    const fix = await conflictOf(['g', 'entity', 'post']);
    expect(fix.split('#')[0]).not.toMatch(/<[a-z]/i);
    expect(fix).toContain('x g query post --feature post');
    expect(fix).not.toContain('<name>');
  });
});

/** A run of every kind that takes a name, and the slice it needs first. */
const RUNS: readonly (readonly [string, readonly string[], readonly string[]])[] = [
  ['resource', ['g', 'resource', 'post'], []],
  ['entity', ['g', 'entity', 'post'], []],
  ['a second entity', ['g', 'entity', 'gift', '--feature', 'post'], ['g', 'entity', 'post']],
  ['policy', ['g', 'policy', 'post'], ['g', 'entity', 'post']],
  ['action', ['g', 'action', 'publish', '--feature', 'post'], ['g', 'entity', 'post']],
  ['mutator', ['g', 'mutator', 'publish', '--feature', 'post'], ['g', 'entity', 'post']],
  ['query', ['g', 'query', 'top', '--feature', 'post'], ['g', 'entity', 'post']],
  ['job', ['g', 'job', 'sync', '--feature', 'post'], ['g', 'entity', 'post']],
  ['task', ['g', 'task', 'nightly', '--feature', 'post'], ['g', 'entity', 'post']],
  ['cron-job', ['g', 'cron-job', 'sweep', '--feature', 'post'], ['g', 'entity', 'post']],
  ['backfill', ['g', 'backfill', 'slugs', '--feature', 'post'], ['g', 'entity', 'post']],
  ['purge', ['g', 'purge', 'retained', '--feature', 'post'], ['g', 'entity', 'post']],
  ['export-rows', ['g', 'export-rows', 'dump', '--feature', 'post'], ['g', 'entity', 'post']],
  ['webhook-receiver', ['g', 'webhook-receiver', 'billing-event'], []],
  ['admin:page', ['g', 'admin:page', 'ops'], []],
  ['route', ['g', 'route', 'posts'], []],
  ['island', ['g', 'island', 'picker', '--at', 'apps/web/app/post'], ['g', 'entity', 'post']],
  ['guard', ['g', 'guard', 'house-rule'], []],
  ['app', ['g', 'app', 'console'], []],
  ['package', ['g', 'package', 'billing-core'], []],
];

describe('unit · no conflict fix overwrites what the author wrote', () => {
  test.each(RUNS)(
    'x g %s, over its own files edited: every printed fix keeps them',
    async (_kind, argv, before) => {
      if (before.length > 0) await generateCommand.run(contextFor(before));
      await generateCommand.run(contextFor(argv));
      const mine = new Map<string, string>();
      for await (const path of new Bun.Glob('{apps,packages,guards}/**/*.{ts,tsx}').scan(root)) {
        const text = `${await Bun.file(join(root, path)).text()}// the author's own line\n`;
        await Bun.write(join(root, path), text);
        mine.set(path, text);
      }
      const again = await generateCommand.run(contextFor(argv));
      const fixes = (again.findings ?? [])
        .filter((one) => one.code === 'X_GENERATE_CONFLICT')
        .map((one) => one.fix);
      expect(fixes.length).toBeGreaterThan(0);
      for (const fix of fixes) {
        expect(fix).not.toContain('--force');
        expect([fix, fixProblem(fix)]).toEqual([fix, undefined]);
      }
      // One finding per file, and the same command on most of them: each is run once.
      for (const fix of new Set(fixes.map((one) => one.split('   #')[0] ?? ''))) {
        if (!fix.startsWith('x g ')) continue;
        const ran = await generateCommand.run(contextFor(argvOf(fix)));
        const codes = (ran.findings ?? []).map((one) => one.code);
        expect([fix, codes.includes('X_GENERATE_CONFLICT')]).toEqual([fix, false]);
        for (const [path, text] of mine) {
          // The API index and the role map are appended to by every run; the line stays.
          expect([
            fix,
            path,
            (await Bun.file(join(root, path)).text()).includes("// the author's own line"),
          ]).toEqual([fix, path, true]);
          if (/\/(?:app|site)\/|^guards\//.test(path) && !path.endsWith('/policy.ts')) {
            expect(await Bun.file(join(root, path)).text()).toBe(text);
          }
        }
      }
    },
  );

  test('an entity for a slice whose repo.ts reads an entity.ts that is gone', async () => {
    const path = 'apps/web/app/billing/repo.ts';
    const repo =
      "import type { Ledger } from './entity';\nexport const mine = (row: Ledger) => row;\n";
    await Bun.write(join(root, path), repo);
    const fix = await conflictOf([
      'g',
      'entity',
      'add-on',
      '--feature',
      'billing',
      '--locales',
      'en',
    ]);
    expect(fix).toStartWith('x g entity add-on --locales en   # ');
    expect(fix).not.toContain('--force');
    expect(fix).toContain(path);
    const ran = await generateCommand.run(contextFor(argvOf(fix)));
    const written = (ran.data as { files: readonly string[] }).files;
    const entity = written.find((file) => /\/entity(?:-add-on)?\.ts$/.test(file)) ?? '';
    expect(await Bun.file(join(root, entity)).text()).toContain("entity('add_ons', {");
    expect(await Bun.file(join(root, path)).text()).toBe(repo);
  });

  test('every printed fix writes into the slice the file is in, never a second one', async () => {
    const site = '--surface site'.split(' ');
    for (const [first, again, slice] of [
      // The app keeps the slice under the plural, where a resource's page lands.
      [['entity', 'gift', '--feature', 'gifts'], ['resource', 'gift'], 'apps/web/app/gifts/'],
      [['entity', 'note', ...site], ['entity', 'note', ...site], 'apps/web/site/note/'],
      [['policy', 'memo', ...site], ['policy', 'memo', ...site], 'apps/web/site/memo/'],
    ] as const) {
      const page = 'apps/web/app/gifts/page.tsx';
      await Bun.write(join(root, page), 'export const mine = 1;\n');
      await generateCommand.run(contextFor(['g', ...first]));
      const refused = await generateCommand.run(contextFor(['g', ...again]));
      const fixes = (refused.findings ?? []).map((one) => one.fix.split('   #')[0] ?? '');
      expect(fixes.length).toBeGreaterThan(0);
      for (const fix of new Set(fixes)) {
        const ran = await generateCommand.run(contextFor(argvOf(fix)));
        const files = (ran.data as { files: readonly string[] }).files;
        const inSlice = files.filter((path) => /\/(?:app|site)\//.test(path));
        expect([fix, inSlice.length > 0]).toEqual([fix, true]);
        expect([fix, inSlice.filter((path) => !path.startsWith(slice))]).toEqual([fix, []]);
      }
    }
  });

  test('a refused name is handed back with every column and flag of the run', async () => {
    await Bun.write(join(root, 'apps/web/app/posts/.keep'), '');
    const tail = 'number:text due:date:nullable --feature posts --locales en';
    for (const [name, free] of [
      ['gifts', 'gift'],
      ['promise', 'promise-entity'],
    ]) {
      const argv = `g entity ${name} ${tail}`.split(' ');
      const refused = await generateCommand.run(contextFor(argv)).catch((error: unknown) => error);
      const fix = (refused as { readonly fix?: string }).fix ?? '';
      // The flags in the spec's order, each with its value.
      expect(fix.split(' ').sort()).toEqual(`x g entity ${free} ${tail}`.split(' ').sort());
      expect(fix).toContain(' --feature posts');
      const ran = await generateCommand.run(contextFor(argvOf(fix)));
      const entity = (ran.data as { files: readonly string[] }).files[0] ?? '';
      expect(await Bun.file(join(root, entity)).text()).toContain('due: date().nullable(),');
      await rm(join(root, 'apps/web/app/posts'), { recursive: true });
      await Bun.write(join(root, 'apps/web/app/posts/.keep'), '');
    }
  });

  test('a refused column is handed back with every flag of the run', async () => {
    await Bun.write(join(root, 'apps/web/app/posts/.keep'), '');
    const argv = 'g entity gift title:string --feature posts --locales en'.split(' ');
    const refused = await generateCommand.run(contextFor(argv)).catch((error: unknown) => error);
    const fix = (refused as { readonly fix?: string }).fix ?? '';
    expect(fix.split(' ').sort()).toEqual(
      'x g entity gift title:text --feature posts --locales en'.split(' ').sort(),
    );
    const ran = await generateCommand.run(contextFor(argvOf(fix)));
    const files = (ran.data as { files: readonly string[] }).files;
    expect(files[0]).toStartWith('apps/web/app/posts/');
  });

  test('a generator an app has one of names no second one: its fix only looks', async () => {
    for (const [invocation, name] of [
      ['x g sign-in --password', 'password'],
      ['x g invite', 'invite'],
      ['x g helm-monitoring', undefined],
    ] as const) {
      const fix = conflictFix({ root, path: 'apps/web/app/auth/oidc.ts', invocation, name });
      expect(fix).toStartWith('git log --oneline -- apps/web/app/auth/oidc.ts   # ');
      expect([fix, fixProblem(fix)]).toEqual([fix, undefined]);
    }
  });
});
