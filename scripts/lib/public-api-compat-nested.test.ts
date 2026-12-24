// An optional member added INSIDE a type — an inline object literal a member holds, an arm of a
// union of object literals — and a numeric const's value: compatible, as the same member on an
// interface is. Everything beside it in the same text is still held exactly.

import { describe, expect, test } from 'bun:test';
import type { ApiSymbol } from './public-api-compat';
import { classify } from './public-api-compat';
import { parseLock, renderLock } from './public-api-lock';
import { staleDeclarations } from './public-api-migrate';
import { symbolsOf } from './public-api-surface';

const symbol = (text: string): ApiSymbol => {
  const one = symbolsOf({ x: text })['x'];
  if (one === undefined) return expect.unreachable('symbolsOf keeps every name');
  return one;
};

/** `before` as the lock gives it back: digests alone, none of the tree's own help. */
const recorded = (text: string): ApiSymbol => {
  const lock = parseLock(
    JSON.parse(renderLock({ format: 2, version: '1.0.0', entries: { x: { x: symbol(text) } } })),
  );
  if (typeof lock === 'string') return expect.unreachable(lock);
  return lock.entries['x']?.['x'] ?? expect.unreachable('the lock keeps every name');
};

const verdict = (before: string, after: string): string => {
  const change = classify(recorded(before), symbol(after));
  return change.kind === 'same' ? 'same' : `${change.kind}: ${change.why}`;
};

describe('an optional member inside a member’s inline object', () => {
  const holds = (type: string, name = 'default ?') =>
    `interface Column { readonly name : string ; readonly ${name} : ${type} ; }`;
  const KIND = '{ readonly kind : string ; }';
  const CHANGED = 'break: member `default` changed its type';

  test('is compatible, and named with where it is', () => {
    expect(
      verdict(holds(KIND), holds('{ readonly kind : string ; readonly value ? : unknown ; }')),
    ).toBe('compatible: optional `value` added inside `default`');
  });

  test('beside `null`, in an array, in an object in that object, and several at once', () => {
    const search = (more: string) => holds(`{ readonly column : string ; ${more}} | null`);
    const sources = 'readonly sources ? : readonly { readonly column : string ; } [ ] ;';
    expect(verdict(search(''), search(`${sources} `))).toBe(
      'compatible: optional `sources` added inside `default`',
    );
    const rows = (more: string) => holds(`readonly { a : { b : 1 ; ${more}} ; } [ ]`);
    expect(verdict(rows(''), rows('c ? : 2 ; d ? : 3 ; '))).toBe(
      'compatible: optional `c`, `d` added inside `default`',
    );
  });

  test('an optional member it already had is no part of what was added', () => {
    const before = holds('{ kind : string ; note ? : string ; }');
    expect(verdict(before, holds('{ kind : string ; at ? : 1 ; note ? : string ; }'))).toBe(
      'compatible: optional `at` added inside `default`',
    );
  });

  test('a method that takes or answers the object is still judged by its whole text', () => {
    const method = (more: string) => `interface S { read ( o : { a : 1 ; ${more}} ) : void ; }`;
    expect(verdict(method(''), method('b ? : 2 ; '))).toBe('break: member `read` changed its type');
  });

  test.each([
    ['a required member added', '{ readonly kind : string ; readonly value : unknown ; }'],
    ['a member removed', '{ readonly value ? : unknown ; }'],
    ['a member retyped beside the new one', '{ readonly kind : number ; readonly value ? : 1 ; }'],
    ['a member made optional', '{ readonly kind ? : string ; }'],
    ['a member made optional beside a new one', '{ readonly kind ? : string ; value ? : 1 ; }'],
    ['readonly dropped beside the new one', '{ kind : string ; readonly value ? : 1 ; }'],
    ['the object wrapped', 'Readonly < { readonly kind : string ; readonly value ? : 1 ; } >'],
    ['another arm beside it', '{ readonly kind : string ; readonly value ? : 1 ; } | null'],
  ])('%s is a break', (_what, type) => {
    expect(verdict(holds(KIND), holds(type))).toBe(CHANGED);
  });

  test('the member itself made required is a break, whatever its object gained', () => {
    const after = holds('{ readonly kind : string ; readonly value ? : 1 ; }', 'default');
    expect(verdict(holds(KIND), after)).toBe('break: member `default` became required');
  });

  // Inside a call, a `keyof`, a condition or another type's argument the object is not simply
  // read: `keyof { a ; b ? }` gains a member of its union, a mapped type a property.
  test.each([
    ['keyof', (body: string) => `keyof { ${body} }`],
    ['keyof beside null', (body: string) => `keyof { ${body} } | null`],
    ['a function’s answer', (body: string) => `( ) => { ${body} } | null`],
    ['a function type', (body: string) => `( o : { ${body} } ) => void`],
    ['a condition', (body: string) => `T extends { ${body} } ? 1 : 2`],
    ['a type argument', (body: string) => `Partial < { ${body} } >`],
    ['an indexed access', (body: string) => `{ ${body} } [ "a" ]`],
    ['an object with an index signature', (body: string) => `{ [ k : string ] : 1 ; ${body} }`],
  ])('under %s it is a break', (_what, within) => {
    expect(verdict(holds(within('a : 1 ;')), holds(within('a : 1 ; b ? : 1 ;')))).toBe(CHANGED);
  });
});

describe('an optional member on an arm of a union of object literals', () => {
  const props = (arms: string) => `type Props = ${arms}`;
  const TEXT = '{ readonly widget : "text" ; readonly value : string ; }';
  const box = (more = '', widget = '"checkbox"') =>
    `{ readonly widget : ${widget} ; readonly value : boolean ; ${more}}`;
  const BEFORE = props(`${TEXT} | ${box()}`);
  const CHANGED = 'break: its type declaration changed, and one of this form is judged by its text';

  test('is compatible', () => {
    expect(verdict(BEFORE, props(`${TEXT} | ${box('readonly unset ? : true ; ')}`))).toBe(
      'compatible: optional `unset` added inside it',
    );
  });

  test('and beside a local type the arms name, which is judged as ever', () => {
    const local = (body: string) => `\nlocal interface Issue { ${body} }`;
    const after = props(`${TEXT} | ${box('unset ? : true ; ')}`);
    expect(verdict(BEFORE + local('a : 1 ;'), after + local('a : 1 ; b ? : 2 ;'))).toBe(
      'compatible: optional `unset` added inside it; local `Issue`: optional `b` added',
    );
    expect(verdict(BEFORE + local('a : 1 ;'), after + local('a : 2 ;'))).toBe(
      'break: the local type `Issue` it names: member `a` changed its type',
    );
  });

  test.each([
    ['a required member added to an arm', `${TEXT} | ${box('readonly unset : true ; ')}`],
    ['a member removed from an arm', `${TEXT} | { readonly widget : "checkbox" ; }`],
    ['a member of an arm retyped', `${TEXT} | ${box().replace('boolean', 'string')}`],
    ['a discriminant changed', `${TEXT} | ${box('', '"check"')}`],
    ['a discriminant changed beside it', `${TEXT} | ${box('unset ? : true ; ', '"check"')}`],
    ['an arm added: a switch over it gains a case', `${TEXT} | ${box()} | { widget : "x" ; }`],
    ['an arm added beside the addition', `${TEXT} | ${box('unset ? : true ; ')} | null`],
  ])('%s is a break', (_what, arms) => {
    expect(verdict(BEFORE, props(arms))).toBe(CHANGED);
  });

  test('an arm removed is a break, with or without the addition beside it', () => {
    expect(verdict(BEFORE, props(TEXT))).toStartWith('break');
    expect(verdict(BEFORE, props(box('unset ? : true ; ')))).toStartWith('break');
    const three = props(`${TEXT} | ${box()} | { widget : "x" ; }`);
    expect(verdict(three, props(`${TEXT} | ${box('unset ? : true ; ')}`))).toBe(CHANGED);
  });

  // `"error" in r` narrowed to the arm that has it: an optional one on the other arm widens what
  // the narrowed code reads, and it no longer compiles.
  test('a name another arm declares is a break: `in` no longer tells them apart', () => {
    const result = (more: string) =>
      props(`{ ok : true ; ${more}} | { ok : false ; error : string ; }`);
    expect(verdict(result(''), result('note ? : string ; '))).toStartWith('compatible');
    expect(verdict(result(''), result('error ? : string ; '))).toBe(CHANGED);
  });

  test('beside an arm this cannot read — a named type — it is a break', () => {
    const named = (more: string) => props(`Named | { a : 1 ; ${more}}`);
    expect(verdict(named(''), named('b ? : 2 ; '))).toBe(CHANGED);
  });

  test('more optional members than the search tries is a break, never a hang', () => {
    const wide = Array.from({ length: 40 }, (_, at) => `m${String(at)} ? : 1 ;`).join(' ');
    expect(verdict(props(`{ a : 1 ; } | { b : 1 ; }`), props(`{ a : 1 ; } | { ${wide} }`))).toBe(
      CHANGED,
    );
  });
});

describe('a numeric const', () => {
  const VALUE = 'compatible: its number changed, and it is still a number';

  test('whose value changed is compatible, an integer, a fraction or a negative', () => {
    expect(verdict('const BOUND = 32', 'const BOUND = 128')).toBe(VALUE);
    expect(verdict('const SHARE = 0 . 5', 'const SHARE = 1')).toBe(VALUE);
    expect(verdict('const MIN = - 7', 'const MIN = 1e+21')).toBe(VALUE);
  });

  test.each([
    ['a string', 'const BOUND = "32"'],
    ['a bigint', 'const BOUND = 32n'],
    ['typed instead of read off its value', 'const BOUND : number'],
    ['an object', 'const BOUND : { readonly max : 32 ; }'],
    ['a function', 'function BOUND ( ) : number'],
  ])('that became %s is a break', (_what, after) => {
    expect(verdict('const BOUND = 32', after)).toStartWith('break');
    expect(verdict(after, 'const BOUND = 32')).toStartWith('break');
  });

  test('a string const whose value changed is still a break: code compares it', () => {
    expect(verdict('const MODE = "a"', 'const MODE = "b"')).toStartWith('break');
  });

  // `typeof BOUND` is the literal type `32`: what was assigned to it no longer is.
  test('named by another type through `typeof`, a new value is still a break', () => {
    const type = (value: string) =>
      `type Exactly = readonly [ typeof BOUND ]\nlocal const BOUND = ${value}`;
    expect(verdict(type('32'), type('128'))).toStartWith('break: the local type `BOUND` it names');
  });

  test('one an older reader recorded by its text is re-read from its tag, not guessed at', () => {
    const old: ApiSymbol = {
      hash: symbol('const BOUND = 32').hash,
      shape: { kind: 'declaration', keyword: 'const', head: 'h' },
    };
    const now = symbol('const BOUND = 128');
    expect(classify(old, now).kind).toBe('break');
    expect([...staleDeclarations({ x: { BOUND: old } }, { x: { BOUND: now } })]).toEqual([
      'x\u0000BOUND',
    ]);
  });
});

describe('a const holding a text of several lines', () => {
  const ddl = (columns: string): string =>
    `const SQL_T = "\\ncreate table t (\\n  ${columns}\\n);"`;

  test('whose text changed is compatible: SQL a caller runs', () => {
    expect(verdict(ddl('id uuid'), ddl('id uuid, at timestamptz'))).toBe(
      'compatible: its text of several lines changed, and it is still one',
    );
  });

  test.each([
    ['a string of one line', 'const SQL_T = "select 1"'],
    ['a number', 'const SQL_T = 1'],
    ['typed instead of read off its value', 'const SQL_T : string'],
  ])('that became %s is a break, and the other way round', (_what, after) => {
    expect(verdict(ddl('id uuid'), after)).toStartWith('break');
    expect(verdict(after, ddl('id uuid'))).toStartWith('break');
  });

  test('named by another type through `typeof`, a new text is still a break', () => {
    const type = (value: string) => `type Exactly = readonly [ typeof SQL_T ]\nlocal ${ddl(value)}`;
    expect(verdict(type('a'), type('b'))).toStartWith('break: the local type `SQL_T` it names');
  });
});

describe('an arm that is an interface of its own', () => {
  const CHANGED_TYPE =
    'break: its type declaration changed, and one of this form is judged by its text';
  const type = (added: string, lines = 'names Actor actor runs\nnames Off off') =>
    `type Entry = ( Actor & { a ? : 1 ; ${added}} ) | Off\n${lines}`;

  test('beside it, a new optional member is compatible', () => {
    expect(verdict(type(''), type('b ? : 2 ; '))).toBe('compatible: optional `b` added inside it');
  });

  test('a name one of the arms has, a required member, or an arm nobody read is a break', () => {
    expect(verdict(type(''), type('runs ? : 2 ; '))).toBe(CHANGED_TYPE);
    expect(verdict(type(''), type('off ? : 2 ; '))).toBe(CHANGED_TYPE);
    expect(verdict(type(''), type('b : 2 ; '))).toBe(CHANGED_TYPE);
    expect(verdict(type('', 'names Off off'), type('b ? : 2 ; ', 'names Off off'))).toBe(
      CHANGED_TYPE,
    );
  });
});
