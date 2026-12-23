/**
 * The `.tsx` loader's JSX prelude: where its factory resolves from, the one specifier the loader
 * intercepts, and the transform's emitted text. The stylesheet half is `module-loader.test.ts`.
 */
import { describe, expect, test } from 'bun:test';
// why: Bun has no native for creating or removing a directory tree, and the only file that can
// prove the prelude resolves is one OUTSIDE this repository — which needs a real temp directory.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os'; // why: same — no Bun native answers the platform temp root.
import { join } from 'node:path'; // why: same — Bun.write and import() both take a joined path.
import { h } from './jsx';
import {
  installRenderLoader,
  JSX_PRELUDE_SPECIFIER,
  preludeSpecifier,
  RENDER_ENTRY,
  RENDER_PACKAGE,
  transformTsx,
} from './module-loader';

describe('installRenderLoader', () => {
  /**
   * Counted in a FRESH `bun`: this process' test preload already installed the loader, so a second
   * call here returns early whatever the guard does, and "did not throw" cannot see a second
   * `Bun.plugin` either — Bun accepts a duplicate registration silently. `bun -e` loads no preload.
   * `Bun.plugin` is non-writable and non-configurable, so it cannot be wrapped; but Bun reads the
   * options' `target` through the prototype chain, once per registration, and a getter there
   * answering the default (`'bun'`) counts each one that names this loader.
   */
  test('is idempotent, so importing the package twice installs one plugin', async () => {
    const loader = join(import.meta.dir, 'module-loader.ts');
    const script = [
      'let registered = 0;',
      "Object.defineProperty(Object.prototype, 'target', { configurable: true, get() {",
      "  if (this.name === 'ultimate-render') registered += 1;",
      "  return 'bun';",
      '} });',
      `const { installRenderLoader } = await import(${JSON.stringify(loader)});`,
      'installRenderLoader();',
      'installRenderLoader();',
      'delete Object.prototype.target;',
      'process.stdout.write(String(registered));',
    ].join('\n');
    const child = Bun.spawn([process.execPath, '-e', script], {
      cwd: import.meta.dir,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [count, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, stderr, count }).toEqual({ code: 0, stderr: '', count: '1' });
  });
});

describe('the JSX prelude resolves from the loader, not from the compiled file', () => {
  /**
   * The load-bearing case, and it only fails outside the repository: the prelude's specifier,
   * resolved from the IMPORTING file, dies at link time with `Cannot find module` anywhere the
   * package is not installed above it — the loader's `onResolve` answers it (a no-op on Bun 1.4.x,
   * oven-sh/bun#40579). A fixture under `packages/` cannot see this: the repo's own
   * `node_modules` answers for it.
   */
  test('a .tsx OUTSIDE the repository compiles AND evaluates', async () => {
    installRenderLoader();
    const root = mkdtempSync(join(tmpdir(), 'ultimate-prelude-'));
    try {
      await Bun.write(
        join(root, 'outside.tsx'),
        // `__xh` is the prelude's own binding, in module scope by the time this line runs — which
        // is what lets the file hand the factory back for an identity check the shape cannot make.
        'export const A = () => <p class="x">hi</p>;\nexport const factory = __xh;\n',
      );
      const mod = (await import(join(root, 'outside.tsx'))) as {
        A: () => unknown;
        factory: unknown;
      };
      // Reference identity, never `toEqual` on the node: a specifier resolving to a SECOND copy of
      // this package answers a structurally identical node, and every brand check that reads it
      // back — `isJsxNode`, `isIslandNode` — would then reject what an out-of-tree module built.
      expect(mod.factory).toBe(h);
      expect(mod.A()).toEqual(h('p', { class: 'x' }, 'hi'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /**
   * `x dev` re-imports an edited route module as `<path>?x-reload=<hash>` — the one cache key Bun
   * honours — and Bun hands the plugin that path QUERY INCLUDED. An anchored `/\.tsx$/` did not
   * match it, so the reload fell through to Bun's own loader, which compiles JSX to
   * `React.createElement`: a `ReferenceError` on the first render of every reloaded page.
   */
  test("a query-suffixed .tsx import compiles through this loader, not through Bun's", async () => {
    installRenderLoader();
    const root = mkdtempSync(join(tmpdir(), 'ultimate-reload-'));
    try {
      const path = join(root, 'page.tsx');
      await Bun.write(path, 'export const A = () => <p>one</p>;\nexport const factory = __xh;\n');
      const first = (await import(path)) as { A: () => unknown };
      await Bun.write(path, 'export const A = () => <p>two</p>;\nexport const factory = __xh;\n');
      const second = (await import(`${path}?x-reload=2`)) as { A: () => unknown; factory: unknown };
      expect(first.A()).toEqual(h('p', null, 'one'));
      expect(second.factory).toBe(h);
      expect(second.A()).toEqual(h('p', null, 'two'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /**
   * Asked of a FRESH `bun`, never of this process: here the loader is installed, so an in-process
   * `import('@ultimat3/render')` could be answered by a hook rather than by Bun's resolution, and
   * agree with `RENDER_ENTRY` whatever that entry is. `bun -e` loads no test preload and installs
   * no plugin; it resolves the name from this directory, the way the package's own files see it.
   */
  test("the resolved entry is the file Bun's own resolution names for the package", async () => {
    expect(RENDER_ENTRY).toBeDefined();
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `process.stdout.write(Bun.resolveSync(${JSON.stringify(RENDER_PACKAGE)}, process.cwd()))`,
      ],
      { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe' },
    );
    const [resolved, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(resolved).toBe(RENDER_ENTRY ?? '');
  });

  /**
   * Two installed copies of this package: a module below the second one that imports
   * `@ultimat3/render` BY NAME gets the copy above it, exactly as `@ultimat3/render/server`
   * already does — only the prelude's private specifier is the loader's. Intercepting every bare
   * `@ultimat3/render` sent the explicit import to the loader's copy while its `/server` sibling
   * resolved locally: one module, two instances of one package.
   */
  test("an app's own `@ultimat3/render` import resolves from the file, not from the loader", async () => {
    installRenderLoader();
    const root = mkdtempSync(join(tmpdir(), 'ultimate-second-copy-'));
    try {
      const copy = join(root, 'node_modules', '@ultimat3', 'render');
      mkdirSync(copy, { recursive: true });
      await Bun.write(
        join(copy, 'package.json'),
        JSON.stringify({ name: RENDER_PACKAGE, type: 'module', exports: { '.': './index.js' } }),
      );
      await Bun.write(join(copy, 'index.js'), "export const copy = 'second';\n");
      await Bun.write(
        join(root, 'explicit.tsx'),
        "import { copy } from '@ultimat3/render';\nexport { copy };\nexport const factory = __xh;\n",
      );
      const mod = (await import(join(root, 'explicit.tsx'))) as { copy: unknown; factory: unknown };
      expect(mod.copy).toBe('second');
      // The prelude still names THIS instance: its nodes are the ones this renderer reads back.
      expect(mod.factory).toBe(h);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The prelude names no machine's directory: two checkouts compile a `.tsx` to the same bytes.
  test('the emitted prelude is the private specifier, never a path or the package name', () => {
    const out = transformTsx('export const A = () => <p />;');
    expect(out).toContain(`from ${JSON.stringify(JSX_PRELUDE_SPECIFIER)};`);
    expect(out).not.toContain('file:');
    expect(out).not.toContain(RENDER_PACKAGE);
  });

  // Inside a `bun build --compile` binary the loader's frame resolves nothing, so no hook can
  // answer the private name: the prelude falls back to the package name, resolved from the file.
  test('with no entry to hand out, the prelude names the package and resolves from the file', () => {
    expect(preludeSpecifier(undefined)).toBe(RENDER_PACKAGE);
    expect(preludeSpecifier('/any/render/src/index.ts')).toBe(JSX_PRELUDE_SPECIFIER);
  });
});

describe('transformTsx', () => {
  test('compiles JSX to the server factory, not to React.createElement', () => {
    const out = transformTsx('export const A = () => <main class="x">hi</main>;');
    expect(out).toContain('__xh("main"');
    expect(out).not.toContain('React.createElement');
  });

  test('imports the factory it emits, so the module has no free variable', () => {
    expect(transformTsx('export const A = () => <p />;')).toContain(
      `import { h as __xh, Fragment as __xFragment } from ${JSON.stringify(JSX_PRELUDE_SPECIFIER)};`,
    );
  });

  test('a fragment compiles to the fragment factory', () => {
    expect(transformTsx('export const A = () => <><i/><b/></>;')).toContain('__xFragment');
  });

  test('the prelude shares line 1, so a reported line number still points at the author', () => {
    const out = transformTsx('const a = 1;\nconst b = 2;\n');
    expect(out.split('\n')[0]).toContain('const a = 1;');
  });

  test('types are stripped — the loader replaces the whole TS pipeline for these files', () => {
    const out = transformTsx('import type { X } from "./x";\nexport const A = (): X => <p />;');
    expect(out).not.toContain('import type');
  });
});

/**
 * What a developer reads when a page breaks. Compiled to generated text with no source map, a parse
 * error named `input.tsx` and the throw below was reported three lines above where it is.
 */
describe('a broken .tsx is reported where its author wrote it', () => {
  const inTemp = async (
    files: Readonly<Record<string, string>>,
    run: (root: string) => unknown,
  ) => {
    installRenderLoader();
    const root = mkdtempSync(join(tmpdir(), 'ultimate-lines-'));
    try {
      for (const [name, text] of Object.entries(files)) await Bun.write(join(root, name), text);
      await run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test('a throw names the line of the source, past types, comments and blank lines', () =>
    inTemp(
      {
        'page.tsx': [
          '// a comment the compiler drops',
          'interface Row {',
          '  readonly id: string;',
          '}',
          '',
          'export const Page = (props: { row: Row }) => <><p>{props.row.id}</p></>;',
          '',
          'export const load = () => {',
          "  throw new TypeError('no row');",
          '};',
          '',
        ].join('\n'),
      },
      async (root) => {
        const page = (await import(join(root, 'page.tsx'))) as { load: () => never };
        const thrown = ((): unknown => {
          try {
            return page.load();
          } catch (error) {
            return error;
          }
        })();
        expect((thrown as Error).stack).toContain(`${join(root, 'page.tsx')}:9:`);
      },
    ));

  test('a parse error names the file, through whatever imported it', () =>
    inTemp(
      {
        'broken.tsx': 'export const A = () => {\n  const x = ;\n  return <p>{x}</p>;\n};\n',
        'page.tsx': "import { A } from './broken';\nexport const Page = () => <A />;\n",
      },
      async (root) => {
        const failed: unknown = await import(join(root, 'page.tsx')).catch(
          (error: unknown) => error,
        );
        const { file, line, column } = (failed as { position: Record<string, unknown> }).position;
        expect({ file, line, column }).toEqual({
          file: join(root, 'broken.tsx'),
          line: 2,
          column: 13,
        });
      },
    ));
});
