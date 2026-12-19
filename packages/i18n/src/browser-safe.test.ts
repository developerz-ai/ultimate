// A browser-only app (Vite, Tauri) translates with this package and no server under it: the barrel
// and `./subset` must evaluate with every `node:` builtin swapped for an empty module, as Vite
// swaps it, and no `process`/`Bun`/`Buffer` in the realm — then translate over a catalog object
// the app already holds. Importing a builtin is fine; calling one at evaluation is not.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no directory-removal API, and the fixture directory is this process's own.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API; the entry sits INSIDE the package so `@ultimat3/i18n` resolves
// through the workspace exactly as an app's import does.
import { join } from 'node:path';
// why: the only way to evaluate a bundle in a realm with no `process`, `Bun` or `Buffer` in it.
import { createContext, runInContext } from 'node:vm';
import type { BunPlugin } from 'bun';

/** Gitignored repo-wide; one directory per process so concurrent runs never delete each other. */
const FIXTURE_DIR = join(import.meta.dir, '..', '.tmp', `browser-safe-${process.pid}`);

afterAll(async () => {
  await rm(FIXTURE_DIR, { recursive: true, force: true });
});

/** Vite's treatment of a builtin: an empty module. Bun's own `node:path` polyfill would hide it. */
const browserExternal: BunPlugin = {
  name: 'browser-external',
  setup(build) {
    build.onResolve({ filter: /^node:/ }, (args) => ({ path: args.path, namespace: 'external' }));
    build.onLoad({ filter: /.*/, namespace: 'external' }, () => ({
      loader: 'js',
      contents: 'module.exports = {};',
    }));
  },
};

/** A browser module has no file on disk. */
const BROWSER_IMPORT_META: Record<string, string> = {
  'import.meta.dir': 'undefined',
  'import.meta.dirname': 'undefined',
  'import.meta.path': 'undefined',
  'import.meta.main': 'false',
  'import.meta.url': '"https://app.test/bundle.js"',
};

/** What a browser realm has, and nothing Node or Bun adds. */
const WEB_GLOBALS = [
  'AbortController',
  'AbortSignal',
  'TextDecoder',
  'TextEncoder',
  'URL',
  'clearTimeout',
  'console',
  'crypto',
  'queueMicrotask',
  'setTimeout',
  'structuredClone',
] as const;

/**
 * Bundles `source` for the browser and evaluates it in a web-only realm. Answers what the bundle
 * left on `globalThis.probe`, or the error evaluation threw as `{ threw }`.
 */
async function runInBrowser(name: string, source: string): Promise<unknown> {
  const entry = join(FIXTURE_DIR, `${name}.ts`);
  await Bun.write(entry, source);
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'iife',
    plugins: [browserExternal],
    define: BROWSER_IMPORT_META,
  });
  const output = built.outputs[0];
  if (!built.success || output === undefined) {
    return expect.unreachable(`${name} did not bundle: ${built.logs.map(String).join('; ')}`);
  }
  const ambient = globalThis as unknown as Record<string, unknown>;
  const realm = createContext(Object.fromEntries(WEB_GLOBALS.map((key) => [key, ambient[key]])));
  try {
    runInContext(await output.text(), realm);
  } catch (error) {
    return { threw: String(error) };
  }
  return realm['probe'];
}

describe('@ultimat3/i18n in a browser bundle', () => {
  test('the barrel evaluates and translates over a catalog the app already loaded', async () => {
    const probe = await runInBrowser(
      'barrel',
      [
        // The whole namespace kept live, as core's probe does: an export left unused could be
        // dropped by the bundler, and its module's evaluation with it.
        "import * as i18n from '@ultimat3/i18n';",
        '(globalThis as Record<string, unknown>).everything = i18n;',
        "const t = i18n.catalogTranslator(i18n.loadCatalog({ greet: { hello: 'Hi {name}' } }), 'en');",
        "(globalThis as Record<string, unknown>).probe = [t('greet.hello', { name: 'Ada' }), t('nope')];",
      ].join('\n'),
    );
    expect(probe).toEqual(['Hi Ada', '⟦nope⟧']);
  }, 60_000);

  test('./subset evaluates and translates over a subset the app already holds', async () => {
    const probe = await runInBrowser(
      'subset',
      [
        "import * as subset from '@ultimat3/i18n/subset';",
        '(globalThis as Record<string, unknown>).everything = subset;',
        "const t = subset.subsetTranslator({ locale: 'en', catalog: { items_one: '{count} item', items_other: '{count} items' } });",
        "(globalThis as Record<string, unknown>).probe = [t('items', { count: 1 }), t('items', { count: 2 })];",
      ].join('\n'),
    );
    // Both plural branches: a regression that always picks `_other` reads `1 items`.
    expect(probe).toEqual(['1 item', '2 items']);
  }, 60_000);

  // The harness must be able to fail, or a green run says nothing about the entries above.
  test('a module that calls a node: builtin at evaluation is caught', async () => {
    const probe = await runInBrowser(
      'calls-node',
      "import { join } from 'node:path';\n(globalThis as Record<string, unknown>).probe = join('a', 'b');\n",
    );
    expect(probe).toMatchObject({ threw: expect.stringContaining('join') });
  }, 60_000);
});
