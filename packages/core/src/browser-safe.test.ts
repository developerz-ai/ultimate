// A browser bundle of core must evaluate with no Node runtime under it. A Vite or Tauri app has
// no `node:path` to call: its bundler swaps every `node:*` import for an empty stand-in, so a
// module that CALLS one at evaluation throws before the app's first line, and the app ships a
// `node:path` shim to get past an import it never uses. Importing is fine; calling is not.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no directory-removal API, and the fixture directory is this process's own.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API; the entry is written INSIDE the package so `@ultimat3/core`
// resolves through the workspace exactly as an app's import does.
import { join } from 'node:path';
// why: the only way to evaluate a bundle in a realm with no `process`, `Bun` or `Buffer` in it.
import { createContext, runInContext } from 'node:vm';
import type { BunPlugin } from 'bun';

/** Gitignored repo-wide; one directory per process so concurrent runs never delete each other. */
const FIXTURE_DIR = join(import.meta.dir, '..', '.tmp', `browser-safe-${process.pid}`);

afterAll(async () => {
  await rm(FIXTURE_DIR, { recursive: true, force: true });
});

/**
 * What Vite does with a builtin in a browser build: an empty module. Bun's own browser target
 * polyfills `node:path` instead, which would hide exactly the call this test exists to catch.
 */
const browserExternal: BunPlugin = {
  name: 'browser-external',
  setup(build) {
    build.onResolve({ filter: /^node:/ }, (args) => ({
      path: args.path,
      namespace: 'browser-external',
    }));
    build.onLoad({ filter: /.*/, namespace: 'browser-external' }, () => ({
      loader: 'js',
      contents: 'module.exports = {};',
    }));
  },
};

/** A browser module has no file on disk: `import.meta.dir` and friends are absent there. */
const BROWSER_IMPORT_META: Record<string, string> = {
  'import.meta.dir': 'undefined',
  'import.meta.dirname': 'undefined',
  'import.meta.path': 'undefined',
  'import.meta.main': 'false',
  'import.meta.url': '"https://app.test/bundle.js"',
};

/** The web platform a browser realm has, and nothing Node or Bun adds to it. */
const WEB_GLOBALS = [
  'AbortController',
  'AbortSignal',
  'Blob',
  'DOMException',
  'Event',
  'EventTarget',
  'Headers',
  'ReadableStream',
  'Request',
  'Response',
  'TextDecoder',
  'TextEncoder',
  'TransformStream',
  'URL',
  'URLSearchParams',
  'WritableStream',
  'atob',
  'btoa',
  'clearInterval',
  'clearTimeout',
  'console',
  'crypto',
  'fetch',
  'performance',
  'queueMicrotask',
  'setInterval',
  'setTimeout',
  'structuredClone',
] as const;

function browserRealm(): Record<string, unknown> {
  const ambient = globalThis as unknown as Record<string, unknown>;
  return Object.fromEntries(WEB_GLOBALS.map((name) => [name, ambient[name]]));
}

/**
 * Bundles `specifier` keeping EVERY export, so no module of its graph is shaken out — a dev server
 * evaluates them all — and evaluates the bundle in a realm with web globals only. Answers the
 * error the evaluation threw, `undefined` when it evaluated clean.
 */
async function evaluateInBrowser(specifier: string): Promise<string | undefined> {
  const entry = join(FIXTURE_DIR, `${specifier.replace(/\W+/g, '_')}.ts`);
  await Bun.write(
    entry,
    `import * as all from ${JSON.stringify(specifier)};\n(globalThis as Record<string, unknown>).probe = all;\n`,
  );
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'iife',
    plugins: [browserExternal],
    define: BROWSER_IMPORT_META,
  });
  const output = built.outputs[0];
  if (!built.success || output === undefined) {
    return expect.unreachable(`${specifier} did not bundle: ${built.logs.map(String).join('; ')}`);
  }
  const realm = createContext(browserRealm());
  try {
    runInContext(await output.text(), realm);
    return undefined;
  } catch (error) {
    return String(error);
  }
}

/** The modules that import a `node:` builtin and must still evaluate without one. */
const NODE_IMPORTING = [
  'version.ts',
  'image/raster-worker-bundle.ts',
  'app-dir.ts',
  'cache-eviction.ts',
  'secret-source.ts',
  'secrets-store.ts',
] as const;

describe('core in a browser bundle', () => {
  for (const file of NODE_IMPORTING) {
    test(`${file} evaluates with no node: builtin and no Node global`, async () => {
      expect(await evaluateInBrowser(join(import.meta.dir, file))).toBeUndefined();
    }, 60_000);
  }

  // The barrel is what an app writes, and a dev server evaluates every module behind it.
  test('the @ultimat3/core barrel evaluates with every export kept', async () => {
    expect(await evaluateInBrowser('@ultimat3/core')).toBeUndefined();
  }, 60_000);

  // The probe must be able to fail, or a green run proves nothing about the modules above.
  test('a module that calls a node: builtin at evaluation is caught', async () => {
    const caller = join(FIXTURE_DIR, 'calls-node.ts');
    await Bun.write(
      caller,
      "import { resolve } from 'node:path';\nexport const here = resolve('a', 'b');\n",
    );
    expect(await evaluateInBrowser(caller)).toContain('resolve');
  }, 60_000);
});
