// The vendor as a function: what wrapping a built file does to it, how a group's imports become a
// call, and the one fact about Solid the wrapping rests on.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no recursive delete; `rm(…, { force: true })` removes a root that may not exist.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import { contentHash } from '@ultimat3/render/server';
import { IslandBuildFailedError } from './errors';
import type { VendorChunk } from './island-vendor';
import { isVendorChunk } from './island-vendor';
import { factoryVendor, ownSolid } from './island-vendor-factory';
import { holdsVendorSpecifier, vendorPlaceholder } from './island-vendor-imports';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'vendor-factory'));
const NONCE = 'a'.repeat(32);
const SOLID = JSON.stringify(vendorPlaceholder('solid-js', NONCE));
const WEB = JSON.stringify(vendorPlaceholder('@solidjs/web', NONCE));

const vendorOf = (code: string, files = 1): VendorChunk => ({
  specifierOf: () => './vendor-solid.0.js',
  files: Array.from({ length: files }, (_, index) => {
    const url = `/islands/vendor-solid.${String(index)}.js`;
    return { url, code, bytes: code.length, loads: [url] };
  }),
});

beforeAll(() => rm(ROOT, { recursive: true, force: true }));
afterAll(() => rm(ROOT, { recursive: true, force: true }));

describe('factoryVendor', () => {
  const COUNTER = 'let n=0;function a(){return ++n}var b=()=>n;export{a as bump,b as read};\n';

  test('runs the file once per key, and answers a key the same copy every time', async () => {
    const [file] = factoryVendor(vendorOf(COUNTER)).files;
    const path = join(ROOT, 'counter.js');
    await Bun.write(path, file?.code ?? '');
    const { default: solidOf } = (await import(path)) as {
      default: (key: string) => { bump: () => number; read: () => number };
    };
    const [one, again, other] = [solidOf('one'), solidOf('one'), solidOf('other')];
    one.bump();
    expect([again.bump(), one.read(), other.read()]).toEqual([2, 2, 0]);
  });

  test('is named by its bytes, as a vendor file every reader knows', () => {
    const vendor = factoryVendor(vendorOf(COUNTER));
    const [file] = vendor.files;
    expect(file?.url).toBe(`/islands/vendor-solid.${contentHash(file?.code ?? '')}.js`);
    expect(isVendorChunk(file?.url ?? '')).toBe(true);
    expect(vendor.specifierOf('solid-js')).toBe(`./${file?.url.split('/').at(-1) ?? ''}`);
    expect(file?.loads).toEqual([file?.url ?? '']);
  });

  test.each([
    ['two files', vendorOf(COUNTER, 2)],
    ['an import of its own', vendorOf(`import"./chunk-1.js";${COUNTER}`)],
    ['an export outside the list', vendorOf(`export const c=1;${COUNTER}`)],
    ['no export list', vendorOf('var a=1;\n')],
  ])('refuses a file it cannot wrap: %s', (_, vendor) => {
    expect(() => factoryVendor(vendor)).toThrow(IslandBuildFailedError);
  });
});

describe('ownSolid', () => {
  const own = (code: string): string => ownSolid(code, NONCE, './vendor-solid.1.js', 'key');

  test('takes every named import off one call, aliases and both packages included', () => {
    const code = `import{createSignal as a,flush}from${SOLID};import"./chunk-2.js";import { render as r } from ${WEB};a(r,flush);`;
    expect(own(code)).toBe(
      `import solidOf from"./vendor-solid.1.js";const{createSignal:a,flush,render:r}=solidOf("key");import"./chunk-2.js";a(r,flush);`,
    );
  });

  test('a bare import still runs Solid, and a file importing none is untouched', () => {
    expect(own(`import${SOLID};go();`)).toContain('const{}=solidOf("key");go();');
    expect(own('go();')).toBe('go();');
  });

  test('never takes a name the island already uses', () => {
    const code = `import{flush}from${SOLID};const solidOf=1,solidOf_=2;flush(solidOf);`;
    expect(own(code)).toStartWith('import solidOf__ from');
  });

  test('a form it cannot take off a call stays a placeholder, so the group is not shared', () => {
    for (const code of [`export{For}from${SOLID};`, `import*as s from${SOLID};s.flush();`]) {
      expect(holdsVendorSpecifier(own(code), NONCE)).toBe(true);
    }
  });
});

describe('what the wrapping rests on', () => {
  /**
   * The exported names whose binding is written again after its declaration. Declarations at column
   * 0 only: an unminified bundle indents every inner scope, where a local may share the name.
   */
  const reassigned = (code: string): readonly string[] => {
    const clause = /export\s*\{([^{}]*)\}\s*;?\s*$/.exec(code)?.[1] ?? '';
    return clause.split(',').flatMap((binding) => {
      const [local = '', name = local] = binding.trim().split(/\s+as\s+/);
      const id = local.replaceAll('$', '\\$');
      const declared = new RegExp(`^(?:let|var)\\s+${id}\\b`, 'm').test(code);
      const writes = code.matchAll(
        new RegExp(`(?<![.\\w$])${id}\\s*(?:=(?![=>])|\\+\\+|--|\\|\\|=|\\?\\?=|\\+=)`, 'g'),
      );
      const initialised = new RegExp(`^(?:let|var)\\s+${id}\\s*=`, 'm').test(code) ? 1 : 0;
      return declared && [...writes].length > initialised ? [name] : [];
    });
  };

  test('the probe sees a binding reassigned, and only that', () => {
    const code =
      'let a = 1;\nlet b;\nvar c = 3;\nfunction set() { a = 2; b = 1; }\nexport { a, b as two, c, set };\n';
    expect(reassigned(code)).toEqual(['a', 'two']);
  });

  // A name taken off a call is the value it had then: an export Solid wrote again would be stale in
  // every island. A Solid release that does so fails here, never in a page.
  test.each(['solid-js', '@solidjs/web'])('%s reassigns no export', async (pkg) => {
    for (const mode of ['production', 'development']) {
      const built = await Bun.build({
        entrypoints: [Bun.resolveSync(pkg, import.meta.dir)],
        target: 'browser',
        format: 'esm',
        conditions: ['browser', mode],
        define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
      });
      const code = (await built.outputs[0]?.text()) ?? '';
      expect(code.length).toBeGreaterThan(100_000);
      expect([mode, reassigned(code)]).toEqual([mode, []]);
    }
  });
});
