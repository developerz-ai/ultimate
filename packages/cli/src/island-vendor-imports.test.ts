// The Solid names a build's outputs import through the vendor placeholder, and the vendor entry
// those names make: every form Bun writes, and every form it cannot read falling back to the whole
// package rather than a vendor missing a binding.

import { describe, expect, test } from 'bun:test';
import {
  emptyVendorNeeds,
  readVendorImports,
  vendorNeedsOf,
  vendorPlaceholder,
  vendorSource,
} from './island-vendor-imports';

const SOLID = JSON.stringify(vendorPlaceholder('solid-js'));
const WEB = JSON.stringify(vendorPlaceholder('@solidjs/web'));

describe('readVendorImports', () => {
  test('a minified named import, aliased or not, names what it imports', () => {
    const needs = emptyVendorNeeds();
    readVendorImports(
      `import{createSignal as a,For}from${SOLID};import{template as t,insert as i}from${WEB};`,
      needs,
    );
    expect([...needs['solid-js'].names].sort()).toEqual(['For', 'createSignal']);
    expect([...needs['@solidjs/web'].names].sort()).toEqual(['insert', 'template']);
    expect(needs['solid-js'].whole).toBe(false);
  });

  test('an unminified import and a re-export are read the same way', () => {
    const needs = emptyVendorNeeds();
    readVendorImports(
      `import {\n  createMemo as m\n} from ${SOLID};\nexport { Show } from ${SOLID};`,
      needs,
    );
    expect([...needs['solid-js'].names].sort()).toEqual(['Show', 'createMemo']);
  });

  test('a side-effect import adds no name and needs nothing whole', () => {
    const needs = emptyVendorNeeds();
    readVendorImports(`import${SOLID};`, needs);
    expect(needs['solid-js']).toEqual({ names: new Set(), whole: false });
  });

  test('a namespace import, a dynamic import and a star re-export need the whole package', () => {
    for (const code of [
      `import*as S from${SOLID};S.createSignal(0);`,
      `const S=await import(${WEB});`,
      `export*from${SOLID};`,
      `import d,{createSignal}from${SOLID};`,
    ]) {
      const needs = emptyVendorNeeds();
      readVendorImports(code, needs);
      const which = code.includes(WEB) ? '@solidjs/web' : 'solid-js';
      expect({ code, whole: needs[which].whole }).toEqual({ code, whole: true });
    }
  });

  test('code that imports no vendor placeholder changes nothing', () => {
    const needs = emptyVendorNeeds();
    readVendorImports(`import{a}from"./chunk-abc.js";const s="solid-js";`, needs);
    expect(needs).toEqual(emptyVendorNeeds());
  });

  test('vendorNeedsOf unions every output, and answers undefined when none imports Solid', () => {
    expect(vendorNeedsOf([{ code: 'export const a=1;' }])).toBeUndefined();
    const needs = vendorNeedsOf([
      { code: `import{createSignal}from${SOLID};` },
      { code: `import{createEffect}from${SOLID};import{render}from${WEB};` },
    ]);
    expect([...(needs?.['solid-js'].names ?? [])].sort()).toEqual(['createEffect', 'createSignal']);
    expect([...(needs?.['@solidjs/web'].names ?? [])]).toEqual(['render']);
  });
});

describe('vendorSource', () => {
  test('re-exports exactly the names asked for, sorted, each once', () => {
    const needs = emptyVendorNeeds();
    needs['solid-js'].names.add('createSignal').add('For');
    needs['@solidjs/web'].names.add('render').add('For');
    expect(vendorSource(needs)).toBe(
      [
        `export { For, createSignal } from 'solid-js';`,
        // `For` is `@solidjs/web`'s re-export of `solid-js`'s: one binding, exported once.
        `export { render } from '@solidjs/web';`,
        '',
      ].join('\n'),
    );
  });

  test('a package needed whole is a star, and the named ones stay explicit beside it', () => {
    const needs = emptyVendorNeeds();
    needs['solid-js'].whole = true;
    needs['@solidjs/web'].whole = true;
    needs['@solidjs/web'].names.add('heldRead');
    expect(vendorSource(needs)).toBe(
      [
        `export * from 'solid-js';`,
        `export * from '@solidjs/web';`,
        // Two stars exporting one name drop it as ambiguous: every name an island named is pinned.
        `export { DEV } from 'solid-js';`,
        `export { heldRead } from '@solidjs/web';`,
        '',
      ].join('\n'),
    );
  });
});
