// A per-domain kit under `apps/<app>/app/<domain>/testing/` moves to `apps/<app>/testing/<domain>/`,
// outside the boot scan. Every module specifier naming it follows — relative ones recomputed, alias
// ones re-tailed — and so do the kit's own relative imports; a kit that cannot move whole stays.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory or recursive-remove API, and the move is checked on disk.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no temp-directory root of its own.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { memoryCodemodApp } from './codemod';
import { fsCodemodApp } from './engine-fs';
import { codemod } from './testing-kits-out-of-app';

const KIT = 'apps/web/app/board/testing/board.fixture.ts';
const MOVED = 'apps/web/testing/board/board.fixture.ts';
const KIT_SOURCE = [
  "import '@ultimat3/testing';",
  "import { Board } from '../board';",
  "import { cell } from './cell';",
  'export const board = (): Board => cell();',
  '',
].join('\n');

const tree = (): Record<string, string> => ({
  [KIT]: KIT_SOURCE,
  'apps/web/app/board/testing/cell.ts': 'export const cell = () => 1;\n',
  'apps/web/app/board/board.ts': 'export type Board = number;\n',
  'apps/web/app/board/board.test.ts': "import { board } from './testing/board.fixture';\n",
  'apps/web/app/other/other.test.ts': [
    "import { mock } from 'bun:test';",
    "import { board } from '../board/testing/board.fixture.ts';",
    "mock.module('../board/testing/cell', () => ({ cell: () => 2 }));",
    "const label = './testing/board.fixture';",
    '',
  ].join('\n'),
  'apps/web/e2e/board.e2e.test.ts':
    "import { board } from '@demo/web/app/board/testing/board.fixture';\n",
  'tsconfig.json': '{ "compilerOptions": { "paths": { "@demo/web/*": ["apps/web/*"] } } }\n',
});

describe('codemod · testing-kits-out-of-app', () => {
  test('is a codemod of the 32.0.0 hop, first carried by 33.1.0', () => {
    expect(codemod.id).toBe('testing-kits-out-of-app');
    expect(codemod.since).toBe('32.0.0');
    expect(codemod.shippedIn).toBe('33.1.0');
  });

  test('moves every kit, repoints every importer and the kit itself, once', async () => {
    const app = memoryCodemodApp(tree());
    const result = await codemod.run(app);
    expect(result.skipped).toEqual([]);
    expect(app.files[KIT]).toBeUndefined();
    expect(app.files['apps/web/testing/board/cell.ts']).toBe('export const cell = () => 1;\n');
    expect(app.files[MOVED]).toBe(KIT_SOURCE.replace("'../board'", "'../../app/board/board'"));
    expect(app.files['apps/web/app/board/board.test.ts']).toBe(
      "import { board } from '../../testing/board/board.fixture';\n",
    );
    expect(app.files['apps/web/app/other/other.test.ts']).toBe(
      [
        "import { mock } from 'bun:test';",
        "import { board } from '../../testing/board/board.fixture.ts';",
        "mock.module('../../testing/board/cell', () => ({ cell: () => 2 }));",
        "const label = './testing/board.fixture';",
        '',
      ].join('\n'),
    );
    expect(app.files['apps/web/e2e/board.e2e.test.ts']).toBe(
      "import { board } from '../testing/board/board.fixture';\n",
    );
    expect([...result.changed].sort()).toEqual(
      [
        KIT,
        MOVED,
        'apps/web/app/board/testing/cell.ts',
        'apps/web/testing/board/cell.ts',
        'apps/web/app/board/board.test.ts',
        'apps/web/app/other/other.test.ts',
        'apps/web/e2e/board.e2e.test.ts',
      ].sort(),
    );
    const after = { ...app.files };
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files).toEqual(after);
  });

  test('an occupied destination leaves that kit and everything naming it as it was', async () => {
    const files: Record<string, string> = {
      ...tree(),
      [MOVED]: 'export const board = 2; // the author’s own\n',
    };
    const app = memoryCodemodApp({ ...files });
    const result = await codemod.run(app);
    expect(result.skipped.map((skip) => skip.path)).toEqual([KIT]);
    expect(result.skipped[0]?.reason).toContain(MOVED);
    for (const path of [MOVED, 'apps/web/app/board/board.test.ts']) {
      expect(app.files[path]).toBe(files[path]);
    }
    // Its sibling still moves, and the kit that stays is repointed to it.
    expect(app.files['apps/web/testing/board/cell.ts']).toBeDefined();
    expect(app.files[KIT]).toContain("from '../../../testing/board/cell'");
  });

  test('a kit whose own relative import resolves to nothing stays, reported', async () => {
    const files = { [KIT]: "import { gone } from './gone';\n" };
    const app = memoryCodemodApp({ ...files });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain("'./gone'");
    expect(app.files).toEqual(files);
  });

  test('a file naming a kit that will not parse keeps the kit where it is', async () => {
    const files = {
      [KIT]: 'export const board = 1;\n',
      'apps/web/app/board/board.test.ts': "import { board } from './testing/board.fixture'\n<<<\n",
    };
    const app = memoryCodemodApp({ ...files });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.path)).toEqual([KIT]);
    expect(result.skipped[0]?.reason).toContain('apps/web/app/board/board.test.ts');
    expect(app.files).toEqual(files);
  });

  // Review #1811: every way a file names a kit — or might, past what a codemod can follow.
  test('a constant template, a module URL, an escaped quote and an aliased mock follow', async () => {
    const quoteKit = "apps/web/app/board/testing/it's.ts";
    const app = memoryCodemodApp({
      [KIT]: "export const sample = new URL('./sample.json', import.meta.url);\n",
      [quoteKit]: 'export {};\n',
      'apps/web/app/board/testing/sample.json': '{}\n',
      'apps/web/app/board/board.test.ts': [
        "import { mock as stub } from 'bun:test';",
        'await import(`./testing/board.fixture`);',
        "import './testing/it\\'s';",
        "stub.module('./testing/board.fixture', () => ({}));",
        '',
      ].join('\n'),
    });
    expect((await codemod.run(app)).skipped).toEqual([]);
    expect(app.files[MOVED]).toBe(
      "export const sample = new URL('../../app/board/testing/sample.json', import.meta.url);\n",
    );
    expect(app.files['apps/web/app/board/board.test.ts']).toBe(
      [
        "import { mock as stub } from 'bun:test';",
        'await import(`../../testing/board/board.fixture`);',
        "import '../../testing/board/it\\'s';",
        "stub.module('../../testing/board/board.fixture', () => ({}));",
        '',
      ].join('\n'),
    );
  });

  test('a computed load, a config path or a tail two apps share keeps every kit it may name', async () => {
    const cases: readonly Record<string, string>[] = [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the input is source text
      { 'apps/web/app/board/b.test.ts': 'await import(`./testing/${name}`);\n' },
      {
        'apps/web/app/board/c.test.ts':
          "const kit = './testing/board.fixture';\nawait import(kit);\n",
      },
      // Round 3: a `.module(…)` no `bun:test` import binds may load it or may not: it stays.
      { 'apps/web/app/board/d.test.ts': "labels.module('./testing/board.fixture');\n" },
      {
        'apps/web/app/board/e.test.ts':
          "import { mock as stub } from 'bun:test';\nexport function f(stub) {\n  stub.module('./testing/board.fixture', () => ({}));\n}\n",
      },
      { 'e2e/f.test.ts': "import '@other/web/app/board/testing/fixtures';\n" },
      {
        'tsconfig.json':
          '{ "compilerOptions": { "paths": { "@kit": ["apps/web/app/board/testing/board.fixture.ts"] } } }\n',
      },
      {
        'apps/admin/app/board/testing/board.fixture.ts': 'export {};\n',
        'e2e/b.test.ts': "import '@demo/app/board/testing/board.fixture';\n",
      },
    ];
    for (const extra of cases) {
      const files = { [KIT]: 'export {};\n', ...extra };
      const app = memoryCodemodApp({ ...files });
      const result = await codemod.run(app);
      expect([Object.keys(extra), result.changed]).toEqual([Object.keys(extra), []]);
      expect(result.skipped.map((skip) => skip.path)).toContain(KIT);
      expect(app.files).toEqual(files);
    }
  });

  test("an alias resolves through its importer's own tsconfig, or the kit stays", async () => {
    const files = {
      [KIT]: 'export {};\n',
      'packages/web/app/board/testing/board.fixture.ts': 'export {};\n',
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@demo/*": ["packages/*"] } } }\n',
      'apps/web/tsconfig.json': '{ "extends": "../../tsconfig.json" }\n',
      'apps/web/e2e/b.test.ts': "import '@demo/web/app/board/testing/board.fixture';\n",
    };
    const app = memoryCodemodApp({ ...files });
    expect((await codemod.run(app)).skipped).toEqual([]);
    expect(app.files[MOVED]).toBe('export {};\n');
    expect(app.files['apps/web/e2e/b.test.ts']).toBe(files['apps/web/e2e/b.test.ts']);
  });

  test('an inherited baseUrl places the paths; an index import resolves before any tail', async () => {
    const files = {
      [KIT]: 'export {};\n',
      'apps/web/app/board/testing/fixtures/index.ts': 'export {};\n',
      'packages/app/board/testing/board.fixture.ts': 'export {};\n',
      'tsconfig.json': '{ "compilerOptions": { "baseUrl": "packages" } }\n',
      'apps/web/tsconfig.json':
        '{ "extends": "../../tsconfig.json", "compilerOptions": { "paths": { "@demo/*": ["*"], "@web/*": ["../apps/web/*"] } } }\n',
      'apps/web/e2e/b.test.ts': "import '@demo/app/board/testing/board.fixture';\n",
      'apps/web/e2e/c.test.ts': "import '@web/app/board/testing/fixtures';\n",
    };
    const app = memoryCodemodApp({ ...files });
    expect((await codemod.run(app)).skipped).toEqual([]);
    expect(app.files[MOVED]).toBe('export {};\n');
    expect(app.files['apps/web/e2e/b.test.ts']).toBe(files['apps/web/e2e/b.test.ts']);
    expect(app.files['apps/web/e2e/c.test.ts']).toBe("import '../testing/board/fixtures';\n");
  });

  // Round 4: each branch of an array `extends` keeps its own chain, and `baseUrl` alone resolves.
  test('a bare import through baseUrl follows; one no config here resolves keeps the kit', async () => {
    const files = {
      [KIT]: 'export {};\n',
      'base.json': '{ "compilerOptions": { "baseUrl": "." } }\n',
      'apps/web/b.json':
        '{ "extends": "../../base.json", "compilerOptions": { "baseUrl": "../../packages" } }\n',
      'apps/web/c.json':
        '{ "extends": "../../base.json", "compilerOptions": { "paths": { "@k/*": ["*"] } } }\n',
      'apps/web/tsconfig.json': '{ "extends": ["./b.json", "./c.json"] }\n',
      'apps/web/e2e/a.test.ts': "import '@k/apps/web/app/board/testing/board.fixture';\n",
      'apps/admin/tsconfig.json': '{ "compilerOptions": { "baseUrl": "../web/app/board" } }\n',
      'apps/admin/e2e/b.test.ts': "import 'testing/board.fixture';\n",
    };
    const app = memoryCodemodApp({ ...files });
    expect((await codemod.run(app)).skipped).toEqual([]);
    expect(app.files['apps/web/e2e/a.test.ts']).toBe("import '../testing/board/board.fixture';\n");
    expect(app.files['apps/admin/e2e/b.test.ts']).toBe(
      "import '../../web/testing/board/board.fixture';\n",
    );
    const unread = {
      [KIT]: 'export {};\n',
      'apps/web/tsconfig.json': '{ "extends": "@cfg/tsconfig" }\n',
      'apps/web/e2e/b.test.ts': "import 'testing/board.fixture';\n",
    };
    const stays = memoryCodemodApp({ ...unread });
    expect((await codemod.run(stays)).skipped.map((skip) => skip.path)).toEqual([KIT]);
    expect(stays.files).toEqual(unread);
    // A local baseUrl beside a package base: the base may map `testing/*` elsewhere, so the
    // import is not followed through the local baseUrl and the kit stays.
    const shadowed = {
      [KIT]: 'export {};\n',
      'apps/admin/tsconfig.json':
        '{ "extends": "@cfg/tsconfig", "compilerOptions": { "baseUrl": "../web/app/board" } }\n',
      'apps/admin/e2e/b.test.ts': "import 'testing/board.fixture';\n",
    };
    const kept = memoryCodemodApp({ ...shadowed });
    expect((await codemod.run(kept)).skipped.map((skip) => skip.path)).toEqual([KIT]);
    expect(kept.files).toEqual(shadowed);
  });

  test('a bunfig preload naming a kit, or a script running one, keeps it', async () => {
    for (const [config, text] of [
      ['apps/web/bunfig.toml', '[test]\npreload = ["./app/board/testing/board.fixture.ts"]\n'],
      [
        'package.json',
        '{ "scripts": { "kit": "bun apps/web/app/board/testing/board.fixture.ts" } }\n',
      ],
    ] as const) {
      const files = { [KIT]: 'export {};\n', [config]: text };
      const app = memoryCodemodApp({ ...files });
      const result = await codemod.run(app);
      expect([config, result.changed]).toEqual([config, []]);
      expect(result.skipped[0]?.reason).toContain(`${config} names a path in its directory`);
      expect(app.files).toEqual(files);
    }
  });

  // The files beside a kit stay where they are: moved, `join(import.meta.dir, 'avatar.png')` misses.
  test('a kit reading its own directory stays, and its siblings still move', async () => {
    for (const own of [
      "import { join } from 'node:path';\nexport const png = () => Bun.file(join(import.meta.dir, 'a.png'));\n",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the input is source text
      'export const png = () => Bun.file(`${import.meta.dirname}/a.png`);\n',
      "export const png = () => Bun.file(__dirname + '/a.png');\n",
      'export const here = import.meta.url;\n',
      'const { dir } = import.meta;\nexport const here = dir;\n',
    ]) {
      const cell = 'apps/web/app/board/testing/cell.ts';
      const app = memoryCodemodApp({ [KIT]: own, [cell]: 'export const cell = 1;\n' });
      const result = await codemod.run(app);
      expect([own, result.skipped.map((skip) => skip.path)]).toEqual([own, [KIT]]);
      expect(result.skipped[0]?.reason).toContain('the directory it stands in');
      expect(app.files[KIT]).toBe(own);
      expect(app.files['apps/web/testing/board/cell.ts']).toBeDefined();
    }
    const placeless = 'if (import.meta.main) console.log(import.meta.env.HOME);\n';
    const moved = memoryCodemodApp({ [KIT]: placeless });
    expect((await codemod.run(moved)).skipped).toEqual([]);
    expect(moved.files[MOVED]).toBe(placeless);
  });

  test('a root importer outside apps/ and packages/ still loads the kit after the move', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kits-'));
    try {
      await Bun.write(join(root, KIT), 'export const board = 42;\n');
      await Bun.write(
        join(root, 'test/setup.ts'),
        "export { board } from '../apps/web/app/board/testing/board.fixture';\n",
      );
      const result = await codemod.run(fsCodemodApp(root));
      expect(result.skipped).toEqual([]);
      expect(await Bun.file(join(root, KIT)).exists()).toBe(false);
      const setup: unknown = await import(join(root, 'test/setup.ts'));
      expect(setup).toMatchObject({ board: 42 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('no kit means no change', async () => {
    const app = memoryCodemodApp({ 'apps/web/testing/board/board.fixture.ts': 'export {};\n' });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });
});
