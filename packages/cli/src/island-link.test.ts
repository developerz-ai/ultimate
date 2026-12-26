// `linkOutputs` on outputs written by hand: the issue's two byte strings, a chain linked leaves
// first, and the import cycle that has no byte-derived name. `island-chunk-names.test.ts` asks the
// same of real `Bun.build` output.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no recursive delete; `rm(…, { force: true })` removes a root that may not exist.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API; `basename` of an output's path, `join` of a folder and a file.
import { basename, join } from 'node:path';
import { contentHash } from '@ultimat3/render/server';
import type { BuiltOutput } from './island-link';
import { filesNamedIn, linkOutputs, sharedChunkName } from './island-link';
import { processRoot } from './process-root-fixture';

/** Issue #1075, in shape: one shared chunk, its two export names swapped between builds. */
const buildOf = (chunk: string): readonly BuiltOutput[] => [
  { path: 'chunk-50bf7646.js', code: chunk },
  {
    path: 'apps/web/app/logs.island.js',
    file: 'apps/web/app/logs.island.tsx',
    code: 'import{g as q}from"./chunk-50bf7646.js";export function mount(){q.runLog()}',
  },
];
const BUILD_A = 'var g=q({baseUrl:""}),y=Fe({baseUrl:""});export{g,y};';
const BUILD_B = 'var y=q({baseUrl:""}),g=Fe({baseUrl:""});export{y,g};';

describe('linkOutputs', () => {
  test('a chunk whose export names moved is a new name, and so is every importer (#1075)', () => {
    const [chunkA, entryA] = linkOutputs(buildOf(BUILD_A));
    const [chunkB, entryB] = linkOutputs(buildOf(BUILD_B));

    expect(chunkA?.identity).not.toBe(chunkB?.identity);
    expect(entryA?.identity).not.toBe(entryB?.identity);
    expect(entryB?.code).toContain(`"./${sharedChunkName(chunkB?.identity ?? '')}"`);
  });

  test('every name is the hash of the final code, linked leaves first', () => {
    const linked = linkOutputs([
      { path: 'a.island.js', file: 'a.island.tsx', code: 'import{x}from"./chunk-mid.js";x();' },
      { path: 'chunk-mid.js', code: 'import{y}from"./chunk-leaf.js";export const x=()=>y;' },
      { path: 'chunk-leaf.js', code: 'export const y=1;' },
    ]);
    const byPath = new Map(linked.map((one) => [one.path, one]));
    const leaf = byPath.get('chunk-leaf.js');
    const mid = byPath.get('chunk-mid.js');

    for (const one of linked) expect(one.identity).toBe(contentHash(one.code));
    expect(mid?.code).toContain(`"./${sharedChunkName(leaf?.identity ?? '')}"`);
    expect(byPath.get('a.island.js')?.imports).toEqual([sharedChunkName(mid?.identity ?? '')]);
  });

  test('an island that embeds a font links in the time its length takes, not the square of it', () => {
    const font = 'd09GMgABAAAA'.repeat(20_000);
    const [linked] = linkOutputs([
      { path: 'font.island.js', file: 'font.island.tsx', code: `export const font="${font}";` },
    ]);
    expect(linked?.imports).toEqual([]);
    expect(linked?.code).toContain(font);
  });

  test('two chunks importing each other are refused with X_BUILD_FAILED, never half-named', () => {
    const cyclic: readonly BuiltOutput[] = [
      { path: 'chunk-a.js', code: 'import"./chunk-b.js";export const a=1;' },
      { path: 'chunk-b.js', code: 'import"./chunk-a.js";export const b=1;' },
    ];
    expect(() => linkOutputs(cyclic)).toThrow(/X_BUILD_FAILED.*chunk import cycle/);
  });
});

describe('the preload table', () => {
  const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'link-table'));
  afterAll(() => rm(ROOT, { recursive: true, force: true }));

  // Real builds: a Bun that writes its table or its helper another way is red here.
  for (const minify of [true, false]) {
    test(`Bun's own is read through the helper it imports, minified: ${String(minify)}`, async () => {
      const sources = {
        'far.ts': `export const far = (name: string) => 'far:' + name;\n`,
        'one.ts': `import { far } from './far';\nexport const one = () => far('one');\n`,
        'two.ts': `import { far } from './far';\nexport const two = () => far('two');\n`,
        'entry.ts': `export const mount = (n: number) => (n === 1 ? import('./one') : import('./two'));\n`,
      };
      for (const [name, source] of Object.entries(sources)) {
        await Bun.write(join(ROOT, name), source);
      }
      const { outputs } = await Bun.build({
        entrypoints: [join(ROOT, 'entry.ts')],
        splitting: true,
        minify,
        target: 'browser',
      });
      const code = new Map<string, string>();
      for (const one of outputs) code.set(basename(one.path), await one.text());
      const codeOf = (spec: string) => code.get(basename(spec));
      const named = filesNamedIn(code.get('entry.js') ?? '', codeOf);
      const holding = (words: string) =>
        [...named].filter(([file]) => codeOf(file)?.includes(words)).map(([, how]) => how);
      // `far` is what both parts need, and the table is the one place the entry names it.
      expect(holding('far:')).toEqual(['preload']);
      expect(named.has('./entry.js')).toBe(false);
    });
  }

  const HELPER =
    'var j,o=(d,e,p,x)=>{for(var c={},a=0;a<e.length;a++)c[e[a]]=p[a];(j||=[]).push([d,c,e])};export{o as k};';
  const codeOf = (spec: string) => (spec === './chunk-h.js' ? HELPER : undefined);
  const rows = '(import.meta.url,["a","b"],[["./own.js",1],["./chunk-b.js"]],0);';

  test('a call of the helper under any name is one; the same call of anything else is the app’s', () => {
    const helped = `import{k as q}from"./chunk-h.js";q${rows}`;
    expect([...filesNamedIn(helped, codeOf)]).toEqual([
      ['./chunk-b.js', 'preload'],
      ['./chunk-h.js', 'load'],
    ]);
    for (const code of [
      `import{k as q,r}from"./chunk-h.js";r${rows}`,
      `import{q}from"./record.js";q${rows}`,
      `const record=(...all)=>all;record${rows}`,
    ]) {
      expect(filesNamedIn(code, codeOf).has('./chunk-b.js')).toBe(false);
    }
  });

  // Each letter of the data was a place to look for a name again: 300 KB took minutes.
  test('it is read past an embedded file as past any other code', () => {
    const data = `export const wasm="${'Ab9'.repeat(100_000)}";`;
    const files = (spec: string) => (spec === './chunk-h.js' ? data + HELPER : undefined);
    const code = `${data}import{k as q}from"./chunk-h.js";q${rows}`;
    expect(filesNamedIn(code, files).get('./chunk-b.js')).toBe('preload');
  });

  test('a method of the same name, and an inner scope that uses the name again, are the app’s', () => {
    const own = '(import.meta.url,["a","b"],[["./own.js"],["./label.js"]],0)';
    const code = `import{k as q}from"./chunk-h.js";q${rows}recorder.q${own};recorder?.q${own};((q)=>q${own})(note);`;
    const named = filesNamedIn(code, codeOf);
    expect([named.has('./chunk-b.js'), named.has('./label.js')]).toEqual([true, false]);
    // The chunk that holds the helper has no table of its own to come first.
    const holder = `${HELPER}recorder.o${own};recorder?.o${own};class R{#o=note;say(){this.#o${own}}}`;
    expect(filesNamedIn(holder, codeOf).has('./label.js')).toBe(false);
  });

  test('a call of the app’s own that only looks like one builds, and is left as it is', () => {
    const own = 'record(import.meta.url,["id"],[[getValue()]],0);';
    const code = `import{k}from"./chunk-h.js";${own}k(import.meta.url,["id"],[[getValue()]],0);`;
    const [linked] = linkOutputs([
      { path: 'a.island.js', file: 'a.island.tsx', code },
      { path: 'chunk-h.js', code: HELPER },
    ]);
    expect(linked?.code).toContain(own);
  });
});
