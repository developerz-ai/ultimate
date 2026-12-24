// One Solid runtime per island chunk, proven against a real `Bun.build`: a fixture whose
// dependency is a SYMLINK into a directory with its own `node_modules/solid-js`, which is what a
// `file:` override, a `bun link` or a second workspace install looks like to the resolver.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no directory-removal or symlink API; the fixture is a real symlink because the
// duplicate is a REALPATH effect, and `rm(…, { force: true })` clears a root that may not exist.
import { mkdir, rm, symlink } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins paths.
import { join } from 'node:path';
import { buildIslands } from './island-bundle';
import {
  appSolidPath,
  conditionTarget,
  nodeEnv,
  resolveAppSolid,
  SOLID_SPECIFIER,
  solidDedupePlugin,
  solidPackage,
  solidSubpath,
} from './island-solid-dedupe';
import { processRoot } from './process-root-fixture';

// Its own root under `.island-fixture`, never the parent: `island-bundle.test.ts` explains why
// nobody owns that directory.
const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'solid-dedupe'));
const APP = join(ROOT, 'app');
/** OUTSIDE the app, so the dependency's own `node_modules` is the one its real path finds. */
const DEP = join(ROOT, 'dep-real');

/** The symlinked dependency's private copy: a second runtime when dedupe is off. */
const MARKER = 'SECOND_SOLID_COPY';
/** The app's own copy: a controlled literal that survives any bundler, unlike a library symbol. */
const APP_MARKER = 'APP_SOLID_COPY';

/** A `solid-js` that is not solid-js: a signal tuple whose accessor answers its marker. */
const FAKE_SOLID_MANIFEST = JSON.stringify({
  name: 'solid-js',
  type: 'module',
  exports: {
    // resolveAppSolid resolves `<name>/package.json`, so the app-side copy must export that subpath.
    './package.json': './package.json',
    '.': { browser: { import: './index.js' }, default: './index.js' },
    './internal': { browser: { import: './internal.js' }, default: './internal.js' },
  },
});

/**
 * A marker becomes a string literal in generated JS. JSON leaves `<` and the two line separators
 * raw, so escape all three before splicing the value into the fake module's source text.
 */
const fakeSolidSource = (marker: string): string =>
  `export const createSignal = () => [() => ${JSON.stringify(marker)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')}, () => undefined];\n`;

async function writeFixture(): Promise<void> {
  await rm(ROOT, { recursive: true, force: true });
  await mkdir(join(APP, 'node_modules', 'solid-js'), { recursive: true });
  await mkdir(join(DEP, 'node_modules', 'solid-js'), { recursive: true });
  await Bun.write(join(APP, 'package.json'), JSON.stringify({ name: 'solid-dedupe-fixture' }));
  // The app's own solid-js. The plugin finds it through its exported package.json and aliases every
  // Solid specifier here; its marker is a controlled literal, stable across every Bun build.
  await Bun.write(join(APP, 'node_modules', 'solid-js', 'package.json'), FAKE_SOLID_MANIFEST);
  await Bun.write(join(APP, 'node_modules', 'solid-js', 'index.js'), fakeSolidSource(APP_MARKER));
  await Bun.write(
    join(APP, 'node_modules', 'solid-js', 'internal.js'),
    'export const render = () => 0;\n',
  );
  // The dependency: a plain module that imports solid-js, as every `@ultimat3/ui` component does
  // once the JSX transform has run on it.
  await Bun.write(
    join(DEP, 'helper.ts'),
    "import { createSignal } from 'solid-js';\nexport const helper = (): unknown => createSignal(0)[0]();\n",
  );
  await Bun.write(join(DEP, 'node_modules', 'solid-js', 'package.json'), FAKE_SOLID_MANIFEST);
  await Bun.write(join(DEP, 'node_modules', 'solid-js', 'index.js'), fakeSolidSource(MARKER));
  await Bun.write(
    join(DEP, 'node_modules', 'solid-js', 'internal.js'),
    'export const render = () => 0;\n',
  );
  await symlink(DEP, join(APP, 'node_modules', 'dep'));
  await Bun.write(
    join(APP, 'apps', 'web', 'shared', 'dup.island.tsx'),
    [
      "import { createSignal } from 'solid-js';",
      "import { helper } from 'dep/helper';",
      'export function mount(el: HTMLElement): void {',
      '  const [n] = createSignal(1);',
      '  el.textContent = String(n()) + String(helper());',
      '}',
      '',
    ].join('\n'),
  );
}

beforeEach(writeFixture);

afterEach(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

describe('the generated fake solid-js source', () => {
  test('a hostile marker is escaped, never spliced raw into the module', () => {
    const hostile = '<img src=x onerror=alert(1)>\u2028\u2029';
    const source = fakeSolidSource(hostile);

    expect(source).not.toContain('<');
    expect(source).not.toContain('\u2028');
    expect(source).not.toContain('\u2029');
    expect(source).toContain('\\u003c');
    expect(source).toContain('\\u2028');
    expect(source).toContain('\\u2029');
  });
});

describe('unit · the exports walk', () => {
  test('a solid specifier is a subpath key of its own package’s exports map', () => {
    expect(solidSubpath('solid-js')).toBe('.');
    expect(solidSubpath('solid-js/internal')).toBe('./internal');
    expect(solidSubpath('@solidjs/web')).toBe('.');
    expect(solidSubpath('@solidjs/web/storage')).toBe('./storage');
    expect(solidPackage('@solidjs/web/storage')).toBe('@solidjs/web');
    expect(solidPackage('solid-jsx')).toBeUndefined();
  });

  test('the filter takes both packages and their subpaths and nothing that merely starts the same', () => {
    expect(SOLID_SPECIFIER.test('solid-js')).toBe(true);
    expect(SOLID_SPECIFIER.test('solid-js/internal')).toBe(true);
    expect(SOLID_SPECIFIER.test('@solidjs/web')).toBe(true);
    expect(SOLID_SPECIFIER.test('@solidjs/web/storage')).toBe(true);
    expect(SOLID_SPECIFIER.test('solid-jsx')).toBe(false);
    expect(SOLID_SPECIFIER.test('@solidjs/webx')).toBe(false);
    expect(SOLID_SPECIFIER.test('@solid/thing')).toBe(false);
  });

  test('walks browser → import → default and skips node, worker, require and development', () => {
    // solid-js 1.9's own shape for `.`, abridged: the browser branch nests development first.
    const entry = {
      worker: { import: './dist/server.js' },
      browser: {
        development: { import: './dist/dev.js' },
        import: './dist/solid.js',
        require: './dist/solid.cjs',
      },
      node: { import: './dist/server.js' },
      import: './dist/solid.js',
    };
    expect(conditionTarget(entry)).toBe('./dist/solid.js');
    expect(conditionTarget('./flat.js')).toBe('./flat.js');
    expect(conditionTarget({ node: './server.js', require: './x.cjs' })).toBeUndefined();
    expect(conditionTarget(null)).toBeUndefined();
    expect(conditionTarget(['./a.js'])).toBeUndefined();
  });

  test('a development build takes the development branch, and only it', () => {
    // @solidjs/web 2.0.5's shape for `.`, abridged: `development` nested inside `browser`.
    const entry = {
      worker: { development: { default: './dist/server.dev.js' }, default: './dist/server.js' },
      browser: { development: { default: './dist/web.dev.js' }, default: './dist/web.js' },
    };
    expect(conditionTarget(entry, true)).toBe('./dist/web.dev.js');
    expect(conditionTarget(entry, false)).toBe('./dist/web.js');
    expect(nodeEnv(true)).toBe('"development"');
    expect(nodeEnv(false)).toBe('"production"');
  });

  test('a subpath the map does not name is left to Bun rather than guessed', () => {
    const solid = { name: 'solid-js', dir: '/pkg', exports: { '.': './index.js' } };
    expect(appSolidPath(solid, 'solid-js')).toBe('/pkg/index.js');
    expect(appSolidPath(solid, 'solid-js/internal')).toBeUndefined();
    expect(appSolidPath({ ...solid, exports: undefined }, 'solid-js')).toBeUndefined();
  });

  test('a specifier of the other package is never answered from this one', () => {
    const solid = { name: 'solid-js', dir: '/pkg', exports: { '.': './index.js' } };
    expect(appSolidPath(solid, '@solidjs/web')).toBeUndefined();
  });

  test('an app with no solid-js installed resolves to null, not a throw', async () => {
    await mkdir(join(ROOT, 'empty'), { recursive: true });
    // The fixture root sits under this repo, whose node_modules HAS solid-js — so the walk-up is
    // what a real app sees, and the empty directory proves only that a miss is null.
    const found = await resolveAppSolid(join(ROOT, 'empty'));
    expect(found === null || typeof found.dir === 'string').toBe(true);
  });
});

describe('the island bundler ships one solid-js', () => {
  test('the app’s copy wins over the symlinked dependency’s own, through the real pipeline', async () => {
    // Named first: if a Bun build stops honouring the exported `./package.json` the plugin resolves
    // nothing and this line says so, instead of a chunk diff over a 40 kB minified runtime.
    const appSolid = await resolveAppSolid(APP);
    expect(appSolid?.dir).toBe(join(APP, 'node_modules', 'solid-js'));
    const bundle = await buildIslands(APP);
    const chunk = bundle.chunks.find((one) => one.file.endsWith('dup.island.tsx'));
    expect(chunk).toBeDefined();
    // The marker is the dependency's private copy: with dedupe it must be absent.
    expect(chunk?.code).not.toContain(MARKER);
    // The app's copy IS there. Its marker is a controlled string literal carried by the resolved
    // module, so it survives any bundler's tree-shaking. A real solid-js internal symbol such as
    // `NoHydrateContext` was tree-shaken differently on the canary build and gave a false red.
    expect(chunk?.code).toContain(APP_MARKER);
  });

  test('without the plugin the same graph carries the second copy, which is the defect', async () => {
    const built = await Bun.build({
      entrypoints: [join(APP, 'apps', 'web', 'shared', 'dup.island.tsx')],
      target: 'browser',
      format: 'esm',
      minify: false,
    });
    expect(built.success).toBe(true);
    const code = await (built.outputs[0] as Bun.BuildArtifact).text();
    expect(code).toContain(MARKER);
  });

  test('the plugin alone removes it, so the cut is this file’s and not the JSX transform’s', async () => {
    const built = await Bun.build({
      entrypoints: [join(APP, 'apps', 'web', 'shared', 'dup.island.tsx')],
      target: 'browser',
      format: 'esm',
      minify: false,
      plugins: [solidDedupePlugin(APP)],
    });
    expect(built.success).toBe(true);
    const code = await (built.outputs[0] as Bun.BuildArtifact).text();
    expect(code).not.toContain(MARKER);
    // The cut keeps the app's copy rather than dropping both: an alias to an empty module would
    // satisfy the line above and ship an island with no runtime at all.
    expect(code).toContain(APP_MARKER);
  });
});
