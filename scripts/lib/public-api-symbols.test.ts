// What a symbol's text carries beyond its own declaration: the local types it names, and — on an
// `inherits` line the hash never reads — each interface its `extends` clause names, followed
// through imports, so a member re-declared from a parent is judged against the parent.

import { describe, expect, test } from 'bun:test';
import { symbolsOf } from './public-api-surface';
import { symbolReader } from './public-api-symbols';

const tree = (files: Record<string, string>) => ({
  files: new Map(Object.entries(files)),
  specifiers: new Map([['@a/b', 'index.d.ts']]),
});

describe('public-api-symbols · inherited members', () => {
  const files = {
    'index.d.ts': [
      "import type { Arm } from './arm';",
      'export interface Target extends Arm { readonly browser: B; }',
    ].join('\n'),
    'arm.d.ts': [
      "import type { Dial } from './dial';",
      'export interface Arm extends Dial { readonly page: P; }',
    ].join('\n'),
    'dial.d.ts': 'export interface Dial { readonly proxy?: string; }',
  };

  test('each ancestor, through imports, is an `inherits` line after the declaration', () => {
    const text = symbolReader(tree(files))('index.d.ts')['Target'] ?? '';
    expect(text.split('\n')).toEqual([
      'interface Target extends Arm { readonly browser : B ; }',
      'inherits interface Arm extends Dial { readonly page : P ; }',
      'inherits interface Dial { readonly proxy ? : string ; }',
    ]);
  });

  test('an `inherits` line never moves the hash: a parent is judged as its own symbol', () => {
    const text = symbolReader(tree(files))('index.d.ts')['Target'] ?? '';
    const own = text.split('\n')[0] ?? '';
    expect(symbolsOf({ x: text })['x']?.hash).toBe(symbolsOf({ x: own })['x']?.hash);
  });
});

// A reviewed supertype is trusted by WHERE it is declared, never by its bare name: a `binds` line,
// read by the shape and never the hash, names the declaration each reviewed name resolves to.
describe('public-api-symbols · reviewed names, by declaration', () => {
  const files = {
    'index.d.ts': [
      "import type { RowUpdate as Patch } from './entity';",
      "import type { RowPatch } from './local';",
      'export interface Repo { update ( p : Patch < T > , q : RowPatch < T > ) : void ; }',
    ].join('\n'),
    'entity.d.ts': "export type { RowUpdate } from './patch-increment';",
    'patch-increment.d.ts': 'export type RowUpdate < Row > = { a : Row ; };',
    'local.d.ts': 'export type RowPatch < T > = { value : T ; };',
  };

  test('each reviewed name is followed through aliases and re-exports to its declaration', () => {
    const text = symbolReader(tree(files))('index.d.ts')['Repo'] ?? '';
    expect(text.split('\n').filter((line) => line.startsWith('binds '))).toEqual([
      'binds Patch patch-increment.d.ts#RowUpdate',
      'binds RowPatch local.d.ts#RowPatch',
    ]);
    const own = text.split('\n')[0] ?? '';
    expect(symbolsOf({ x: text })['x']?.hash).toBe(symbolsOf({ x: own })['x']?.hash);
  });
});

// `{ … }` added to beside an arm with a name of its own is judged by that arm's member names.
describe('public-api-symbols · the arms of a type', () => {
  const files = {
    'index.d.ts': [
      "import type { Actor } from './arm';",
      'export interface Off { readonly off : string ; }',
      'export interface Wide extends Off { readonly w : 1 ; }',
      'export interface Any { [ key : string ] : 1 ; }',
      'export type Entry = ( Actor & { readonly empty ? : string ; } ) | Off | Wide | Any ;',
    ].join('\n'),
    'arm.d.ts': 'export interface Actor { readonly actor : string ; runs ? ( ) : number ; }',
  };

  test('each plain interface is a `names` line; one with an ancestor or an index has none', () => {
    const text = symbolReader(tree(files))('index.d.ts')['Entry'] ?? '';
    expect(text.split('\n').slice(1)).toEqual(['names Actor actor runs', 'names Off off']);
  });

  test('a `names` line never moves the hash', () => {
    const text = symbolReader(tree(files))('index.d.ts')['Entry'] ?? '';
    const own = text.split('\n')[0] ?? '';
    expect(symbolsOf({ x: text })['x']?.hash).toBe(symbolsOf({ x: own })['x']?.hash);
  });
});
