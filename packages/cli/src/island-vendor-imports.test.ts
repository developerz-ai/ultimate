// The Solid names a build's outputs import through the vendor placeholder, and the vendor entries
// those names make: every form Bun writes, and every form it cannot read falling back to the whole
// package rather than a vendor missing a binding.

import { describe, expect, test } from 'bun:test';
import {
  emptyVendorNeeds,
  holdsVendorSpecifier,
  newVendorNonce,
  readVendorImports,
  swapVendorSpecifiers,
  vendorEntries,
  vendorNeedsOf,
  vendorPlaceholder,
} from './island-vendor-imports';

const NONCE = newVendorNonce();
const SOLID = JSON.stringify(vendorPlaceholder('solid-js', NONCE));
const WEB = JSON.stringify(vendorPlaceholder('@solidjs/web', NONCE));

describe('readVendorImports', () => {
  test('a minified named import, aliased or not, names what it imports', () => {
    const needs = emptyVendorNeeds();
    readVendorImports(
      `import{createSignal as a,For}from${SOLID};import{template as t,insert as i}from${WEB};`,
      needs,
      NONCE,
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
      NONCE,
    );
    expect([...needs['solid-js'].names].sort()).toEqual(['Show', 'createMemo']);
  });

  test('a side-effect import adds no name, needs nothing whole, and still imports the package', () => {
    const needs = emptyVendorNeeds();
    readVendorImports(`import${SOLID};`, needs, NONCE);
    expect(needs['solid-js']).toEqual({ names: new Set(), whole: false, imported: true });
  });

  test('a namespace import, a dynamic import and a star re-export need the whole package', () => {
    for (const code of [
      `import*as S from${SOLID};S.createSignal(0);`,
      `const S=await import(${WEB});`,
      `export*from${SOLID};`,
      `import d,{createSignal}from${SOLID};`,
    ]) {
      const needs = emptyVendorNeeds();
      readVendorImports(code, needs, NONCE);
      const which = code.includes(WEB) ? '@solidjs/web' : 'solid-js';
      expect({ code, whole: needs[which].whole }).toEqual({ code, whole: true });
    }
  });

  test('code that imports no vendor placeholder changes nothing', () => {
    const needs = emptyVendorNeeds();
    readVendorImports(`import{a}from"./chunk-abc.js";const s="solid-js";`, needs, NONCE);
    expect(needs).toEqual(emptyVendorNeeds());
  });

  test('the placeholder as a plain string is no import: not read, not swapped', () => {
    const code = `el.textContent=${SOLID};const o={k:${WEB}};`;
    const needs = emptyVendorNeeds();
    readVendorImports(code, needs, NONCE);
    expect(needs).toEqual(emptyVendorNeeds());
    expect(holdsVendorSpecifier(code, NONCE)).toBe(false);
    expect(swapVendorSpecifiers(code, NONCE, () => './vendor-solid.abc.js')).toBe(code);
  });

  test('a specifier under another nonce, or none, is text: not read, not swapped', () => {
    const other = JSON.stringify(vendorPlaceholder('solid-js', newVendorNonce()));
    const code = `const t=\`import(${other}) from"x-vendor-solid:solid-js" import("x-vendor-solid:@solidjs/web")\`;`;
    const needs = emptyVendorNeeds();
    readVendorImports(code, needs, NONCE);
    expect(needs).toEqual(emptyVendorNeeds());
    expect(swapVendorSpecifiers(code, NONCE, () => './vendor-solid.abc.js')).toBe(code);
  });

  test('vendorNeedsOf unions every output, and answers undefined when none imports Solid', () => {
    expect(vendorNeedsOf([{ code: 'export const a=1;', nonce: NONCE }])).toBeUndefined();
    const needs = vendorNeedsOf([
      { code: `import{createSignal}from${SOLID};`, nonce: NONCE },
      { code: `import{createEffect}from${SOLID};import{render}from${WEB};`, nonce: NONCE },
    ]);
    expect([...(needs?.['solid-js'].names ?? [])].sort()).toEqual(['createEffect', 'createSignal']);
    expect([...(needs?.['@solidjs/web'].names ?? [])]).toEqual(['render']);
  });

  test('vendorNeedsOf answers a vendor for an output whose only Solid import is a bare one', () => {
    expect(
      vendorNeedsOf([{ code: `import${SOLID};export const a=1;`, nonce: NONCE }]),
    ).toBeDefined();
  });
});

describe('swapVendorSpecifiers', () => {
  test('rewrites every specifier position, each package to its own file', () => {
    const code = `import{a}from${SOLID};import${WEB};const w=import(${WEB});export*from${SOLID};`;
    const out = swapVendorSpecifiers(code, NONCE, (pkg) =>
      pkg === 'solid-js' ? './s.js' : './w.js',
    );
    expect(out).toBe(
      'import{a}from"./s.js";import"./w.js";const w=import("./w.js");export*from"./s.js";',
    );
    expect(holdsVendorSpecifier(out, NONCE)).toBe(false);
  });
});

describe('vendorEntries', () => {
  test('named imports only: ONE merged entry, each name once, solid-js first', () => {
    const needs = emptyVendorNeeds();
    needs['solid-js'].names.add('createSignal').add('For');
    needs['@solidjs/web'].names.add('render').add('For');
    needs['solid-js'].imported = true;
    needs['@solidjs/web'].imported = true;
    expect(vendorEntries(needs)).toEqual([
      {
        name: 'vendor-solid',
        packages: ['solid-js', '@solidjs/web'],
        source: [
          `export { For, createSignal } from 'solid-js';`,
          // `For` is `@solidjs/web`'s re-export of `solid-js`'s: one binding, exported once.
          `export { render } from '@solidjs/web';`,
          '',
        ].join('\n'),
      },
    ]);
  });

  test('a package imported only for its side effects is imported by the entry', () => {
    const needs = emptyVendorNeeds();
    needs['solid-js'].imported = true;
    expect(vendorEntries(needs)).toEqual([
      { name: 'vendor-solid', packages: ['solid-js'], source: `import 'solid-js';\n` },
    ]);
  });

  test('a package needed whole: one entry PER package, so each namespace is its own', () => {
    const needs = emptyVendorNeeds();
    needs['solid-js'].names.add('createSignal');
    needs['solid-js'].imported = true;
    needs['@solidjs/web'].whole = true;
    needs['@solidjs/web'].imported = true;
    expect(vendorEntries(needs)).toEqual([
      {
        name: 'vendor-solid',
        packages: ['solid-js'],
        source: `export { createSignal } from 'solid-js';\n`,
      },
      // One star per entry: no second star to make `heldRead` ambiguous.
      {
        name: 'vendor-solid-web',
        packages: ['@solidjs/web'],
        source: `export * from '@solidjs/web';\n`,
      },
    ]);
  });
});
