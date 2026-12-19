// Which changes to a call signature every caller survives — an interface method's optional
// trailing parameter, a parameter widened to a reviewed supertype, an overload set — split from
// `public-api-compat.test.ts` by concern, with the same `verdict` over `symbolsOf`.

import { describe, expect, test } from 'bun:test';
import type { ApiSymbol } from './public-api-compat';
import { classify } from './public-api-compat';
import { symbolsOf } from './public-api-surface';

const symbol = (text: string): ApiSymbol => {
  const one = symbolsOf({ x: text })['x'];
  if (one === undefined) return expect.unreachable('symbolsOf keeps every name');
  return one;
};

const verdict = (before: string, after: string): string => {
  const change = classify(symbol(before), symbol(after));
  return change.kind === 'same' ? 'same' : `${change.kind}: ${change.why}`;
};

describe('public-api-compat · interface methods', () => {
  // An implementation with fewer parameters still assigns to a method that gained optional
  // trailing ones, and every call still compiles: `WebhookLedger.disable`'s `options?` (32.0.1).
  const LEDGER = 'interface L { disable ( id : string , reason : string ) : Promise < void > ; }';
  const disable = (params: string, returns = 'Promise < void >'): string =>
    `interface L { disable ( ${params} ) : ${returns} ; }`;

  test('a method that gained optional trailing parameters is compatible, as on a class', () => {
    expect(verdict(LEDGER, disable('id : string , reason : string , options ? : O'))).toBe(
      'compatible: optional trailing parameter(s) added to `disable`',
    );
    expect(
      verdict(
        'interface M extends L { disabled ( ) : ReadonlyMap < string , string > ; }',
        'interface M extends L { disabled ( tenant ? : string ) : ReadonlyMap < string , string > ; }',
      ),
    ).toBe('compatible: optional trailing parameter(s) added to `disabled`');
  });

  test('a method that needs more, takes less, narrows or answers otherwise still breaks', () => {
    const changed = 'break: member `disable` changed its type';
    expect(verdict(LEDGER, disable('id : string , reason : string , options : O'))).toBe(changed);
    expect(verdict(LEDGER, disable('id : string'))).toBe(changed);
    expect(verdict(LEDGER, disable('id : "a" , reason : string , options ? : O'))).toBe(changed);
    expect(verdict(LEDGER, disable('id : string , reason : string , o ? : O', 'void'))).toBe(
      changed,
    );
  });
});

describe('public-api-compat · a parameter widened to a reviewed supertype', () => {
  // `RowPatch` → `RowUpdate` (#1772): every RowPatch is a RowUpdate (public-api-supertypes.ts), so
  // every call compiles, and a method's parameters are bivariant: an implementation still typed
  // `RowPatch` still assigns. Only at the top of a parameter, and only where both hold.
  const ENTITY = [
    'binds RowUpdate entity/src/patch-increment.d.ts#RowUpdate',
    'binds RowPatch entity/src/types.d.ts#RowPatch',
  ].join('\n');
  const bound = (text: string, binds = ENTITY) => `${text}\n${binds}`;
  const repo = (patch: string, returns = 'Promise < T >') =>
    bound(
      `interface Repo < T > { update ( id : string , patch : ${patch} , options ? : O ) : ${returns} ; }`,
    );
  const before = repo('RowPatch < T >');

  test("a method's parameter widened to its reviewed supertype is compatible, named", () => {
    expect(verdict(before, repo('RowUpdate < T >'))).toBe(
      'compatible: `update` takes a reviewed supertype where it took `RowPatch`',
    );
  });

  // `RowPatch<T> = {value:T}` and `RowUpdate<T> = {id:T}` of another module share the names and
  // nothing else: `f({value:1})` stops compiling, so the bare name never earns the review.
  test('the same names declared anywhere but @ultimat3/entity are not the reviewed pair', () => {
    const elsewhere = 'binds RowUpdate app/src/rows.d.ts#RowUpdate';
    const own = (patch: string) =>
      bound(`interface Repo < T > { update ( patch : ${patch} ) : void ; }`, elsewhere);
    expect(verdict(own('RowPatch < T >'), own('RowUpdate < T >'))).toBe(
      'break: member `update` changed its type',
    );
    expect(
      verdict(
        'interface Repo < T > { update ( patch : RowPatch < T > ) : void ; }',
        'interface Repo < T > { update ( patch : RowUpdate < T > ) : void ; }',
      ),
    ).toBe('break: member `update` changed its type');
    const foreignPatch = [
      'binds RowUpdate entity/src/patch-increment.d.ts#RowUpdate',
      'binds RowPatch app/src/rows.d.ts#RowPatch',
    ].join('\n');
    const both = (patch: string) =>
      bound(
        `interface Repo < T > { update ( patch : ${patch} , where : RowPatch < T > ) : void ; }`,
        foreignPatch,
      );
    expect(verdict(both('RowPatch < T >'), both('RowUpdate < T >'))).toBe(
      'break: member `update` changed its type',
    );
  });

  // Both permitted edits at once: the parameter widened AND an optional tail added.
  test('a method widened to its reviewed supertype that also gained an optional tail is compatible', () => {
    const method = (params: string) =>
      bound(`interface Repo < T > { update ( ${params} ) : Promise < T > ; }`);
    expect(verdict(method('p : RowPatch < T >'), method('p : RowUpdate < T > , opts ? : O'))).toBe(
      'compatible: `update` takes a reviewed supertype where it took `RowPatch`',
    );
  });

  test('an unreviewed type, a return, a property or a callback parameter still breaks', () => {
    const changed = 'break: member `update` changed its type';
    expect(verdict(before, repo('Partial < T >'))).toBe(changed);
    expect(
      verdict(repo('RowPatch < T >', 'RowPatch < T >'), repo('RowPatch < T >', 'RowUpdate < T >')),
    ).toBe(changed);
    const property = (patch: string) =>
      bound(`interface Repo < T > { update : ( patch : ${patch} ) => void ; }`);
    expect(verdict(property('RowPatch < T >'), property('RowUpdate < T >'))).toBe(changed);
    const callback = (patch: string) =>
      bound(`interface Repo < T > { each ( fn : ( patch : ${patch} ) => void ) : void ; }`);
    expect(verdict(callback('RowPatch < T >'), callback('RowUpdate < T >'))).toBe(
      'break: member `each` changed its type',
    );
  });

  test('a called function accepts it; a function type an app implements does not', () => {
    const plan = (patch: string) =>
      bound(
        `const updatePlan : < Row > ( entity : E < Row > , filter : RowPatch < Row > , patch : ${patch} ) => Q`,
      );
    expect(verdict(plan('RowPatch < Row >'), plan('RowUpdate < Row >'))).toBe(
      'compatible: parameter 3 takes a reviewed supertype of `RowPatch`',
    );
    const hook = (patch: string) => bound(`type Hook = ( patch : ${patch} ) => void`);
    expect(verdict(hook('RowPatch < T >'), hook('RowUpdate < T >'))).toBe(
      'break: parameter 1 changed its type, or no longer accepts what it did',
    );
  });
});

describe('public-api-compat · overloads', () => {
  const MAP = 'function map < T > ( items : readonly T [ ] , o : O ) : Promise < T [ ] >';
  const ALL =
    'function map < T > ( items : readonly T [ ] , o : O & { settle : "all" ; } ) : Promise < S [ ] >';

  test('a function that gained overloads, its old call shape still matched, is compatible', () => {
    expect(verdict(MAP, `${ALL}\n${MAP}`)).toBe(
      'compatible: every recorded call shape still matches an overload with the same return',
    );
  });

  // `export const f = (…) => …` growing an overload has to become `export function f`: same calls.
  test('an arrow const that became overloaded functions, its call shape kept, is compatible', () => {
    const arrow = 'const set : ( name : string , value : string ) => void';
    const overloaded =
      'function set ( line : string ) : void\nfunction set ( name : string , value : string ) : void';
    expect(verdict(arrow, overloaded)).toBe(
      'compatible: every recorded call shape still matches an overload with the same return',
    );
    expect(
      verdict(arrow, 'function set ( line : string ) : void\nfunction set ( n : 1 ) : void'),
    ).toBe(
      'break: the recorded call shape matches no overload with the same return — closest: no overload accepts it',
    );
  });

  test('an old call shape matched only by an overload with a widened return is a break', () => {
    const widened = MAP.replace('Promise < T [ ] >', 'Promise < T [ ] | S [ ] >');
    expect(verdict(MAP, `${ALL}\n${widened}`)).toBe(
      'break: the recorded call shape matches no overload with the same return — closest: its return type changed',
    );
  });

  // TypeScript resolves a call against the FIRST overload whose parameters accept it: a wider
  // overload put in front answers every existing call with its own return type.
  test('a wider overload in front of a recorded one changes its calls: a break', () => {
    const one = 'function f ( x : string ) : string';
    const wider = 'function f ( x : string | number ) : number';
    expect(verdict(one, `${wider}\n${one}`)).toBe(
      'break: the recorded call shape is answered first by an overload with another return',
    );
    expect(verdict(one, `${one}\n${wider}`)).toBe(
      'compatible: every recorded call shape still matches an overload with the same return',
    );
  });

  test('an overload removed from a set is a break; one added is compatible', () => {
    const two = `${ALL}\n${MAP}`;
    expect(verdict(two, MAP)).toContain('break: the recorded call shape');
    expect(verdict(two, `${two}\nfunction map ( ) : void`)).toBe(
      'compatible: every recorded call shape still matches an overload with the same return',
    );
  });
});
