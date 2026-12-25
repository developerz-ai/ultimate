// Which way each keyword of a JSON Schema goes: wider breaks a reader, narrower breaks a sender, and
// a list whose order says nothing is a set.

import { describe, expect, test } from 'bun:test';
import { input, kinds, NULL, nullable, object, output, STRING } from './diff-schema-fixture';
import type { Constraint } from './diff-schema-read';

describe('unit · which way a change goes', () => {
  const WIDER: [string, unknown, unknown][] = [
    ['an enum value added', { enum: ['a', 'b'] }, { enum: ['c', 'b', 'a'] }],
    ['null allowed', STRING, nullable(STRING)],
    ['null allowed by a `type` list', STRING, { type: ['null', 'string'] }],
    ['a kind of value added', STRING, { anyOf: [{ type: 'object' }, STRING] }],
    ['any number, not whole ones', { type: 'integer' }, { type: 'number' }],
    ['a bound loosened', { ...STRING, minLength: 3 }, { ...STRING, minLength: 1 }],
    ['a bound dropped', { type: 'number', maximum: 9 }, { type: 'number' }],
    ['a format dropped', { ...STRING, format: 'uuid' }, STRING],
    ['a pattern dropped', { ...STRING, pattern: '^a' }, STRING],
    ['a literal joined by another', { const: 'a' }, { anyOf: [{ const: 'b' }, { const: 'a' }] }],
    ['an enum opened to any string', { ...STRING, enum: ['a'] }, STRING],
    ['an enum opened to strings of its size', { enum: ['a', 'bc'] }, { ...STRING, maxLength: 2 }],
    ['any value at all', object({ a: STRING }, ['a']), {}],
    ['any value but null', nullable(STRING), { anyOf: [{}, NULL] }],
  ];

  test.each(WIDER)('%s: a sender is safe, a reader is not', (_name, narrow, wide) => {
    expect(kinds(narrow, wide)).toEqual([['additive'], ['breaking']]);
    expect(kinds(wide, narrow)).toEqual([['breaking'], ['additive']]);
  });

  test('neither wider nor narrower is breaking both ways', () => {
    for (const [before, after] of [
      [{ enum: ['a', 'long'] }, { ...STRING, maxLength: 2 }],
      [STRING, { type: 'integer' }],
      [
        { ...STRING, format: 'uuid' },
        { ...STRING, format: 'email' },
      ],
      [
        { ...STRING, pattern: 'a' },
        { ...STRING, pattern: 'a', 'x-ultimate-pattern-flags': 'i' },
      ],
      // `oneOf` counts how many arms fit, so the same arms, not as often each, are other arms.
      [{ oneOf: [STRING, STRING, NULL] }, { oneOf: [STRING, NULL, NULL] }],
    ]) {
      for (const verdict of [...kinds(before, after), ...kinds(after, before)]) {
        expect(verdict).toContain('breaking');
      }
    }
  });

  test('the words say what moved', () => {
    expect(output({ enum: ['a', 'b'] }, { enum: ['b', 'c'] })).toEqual([
      ['breaking', 'output', 'value added: "c"'],
      ['additive', 'output', 'value removed: "a"'],
    ]);
    expect(output(STRING, nullable(STRING))).toEqual([['breaking', 'output', 'null added']]);
    const literals = (...values: string[]) => ({
      anyOf: values.map((value) => ({ const: value })),
    });
    expect(input(literals('a', 'b'), literals('c', 'b', 'a'))).toEqual([
      ['additive', 'input', 'value added: "c"'],
    ]);
    expect(input({ ...STRING, minLength: 1 }, { ...STRING, minLength: 3 })).toEqual([
      ['breaking', 'input', 'minLength 1 -> 3'],
    ]);
  });
});

// Typed by the emitter's own keywords: one it gains needs a row here, and a row needs a verdict.
describe('unit · every keyword that can refuse a value is judged', () => {
  const [flags, rules] = ['x-ultimate-pattern-flags', 'x-ultimate-refinements'] as const;
  const list = { type: 'array', items: STRING };
  const TIGHTER: Record<Constraint, [unknown, unknown]> = {
    type: [{}, STRING],
    enum: [{ enum: ['a', 'b'] }, { enum: ['a'] }],
    const: [STRING, { ...STRING, const: 'a' }],
    format: [STRING, { ...STRING, format: 'uuid' }],
    pattern: [STRING, { ...STRING, pattern: 'a' }],
    [flags]: [
      { ...STRING, pattern: 'a', [flags]: 'i' },
      { ...STRING, pattern: 'a' },
    ],
    [rules]: [STRING, { ...STRING, [rules]: [{ name: 'r', message: 'r' }] }],
    minLength: [STRING, { ...STRING, minLength: 2 }],
    maxLength: [STRING, { ...STRING, maxLength: 2 }],
    minimum: [{ type: 'number' }, { type: 'number', minimum: 2 }],
    maximum: [{ type: 'number' }, { type: 'number', maximum: 2 }],
    minItems: [list, { ...list, minItems: 2 }],
    maxItems: [list, { ...list, maxItems: 2 }],
    items: [list, { ...list, items: { type: 'null' } }],
    properties: [object({ a: STRING }), object({ a: NULL })],
    required: [object({ a: STRING }), object({ a: STRING }, ['a'])],
    additionalProperties: [
      { type: 'object', additionalProperties: { type: 'number' } },
      { type: 'object', additionalProperties: { type: 'integer' } },
    ],
    propertyNames: [{ type: 'object' }, { type: 'object', propertyNames: { enum: ['a'] } }],
    not: [STRING, { ...STRING, not: { enum: ['a'] } }],
    anyOf: [nullable(STRING), { anyOf: [STRING] }],
    oneOf: [STRING, { ...STRING, oneOf: [{ enum: ['a'] }] }],
  };

  test.each(Object.entries(TIGHTER))('%s', (_keyword, [before, after]) => {
    expect(input(before, after).map(([kind]) => kind)).toContain('breaking');
    expect(output(after, before).map(([kind]) => kind)).toContain('breaking');
  });
});

describe('unit · a list that is a set', () => {
  test.each([
    ['enum', { enum: ['a', 'b'] }, { enum: ['b', 'a'] }],
    ['a `type` list', { type: ['string', 'null'] }, { type: ['null', 'string'] }],
    ['anyOf of literals', { anyOf: [{ const: 1 }, { const: 2 }] }, { enum: [2, 1] }],
    ['anyOf', nullable(STRING), { anyOf: [NULL, STRING] }],
    [
      'anyOf of objects a tag tells apart',
      { anyOf: [object({ a: { const: 1 } }, ['a']), object({ a: { const: 2 } }, ['a'])] },
      { anyOf: [object({ a: { const: 2 } }, ['a']), object({ a: { const: 1 } }, ['a'])] },
    ],
    ['oneOf', { oneOf: [STRING, NULL] }, { oneOf: [NULL, STRING] }],
    [
      'rules',
      {
        'x-ultimate-refinements': [
          { name: 'a', message: 'a' },
          { name: 'b', message: 'b' },
        ],
      },
      {
        'x-ultimate-refinements': [
          { name: 'b', message: 'b' },
          { name: 'a', message: 'a' },
        ],
      },
    ],
  ])('%s in another order is no change', (_name, before, after) => {
    expect([input(before, after), output(before, after)]).toEqual([[], []]);
  });

  test('variants that one value may fit are in an order: the first that fits reads it', () => {
    const [a, b] = [object({ a: STRING }), object({ b: STRING })];
    expect(kinds({ anyOf: [a, b] }, { anyOf: [b, a] })).toEqual([['breaking'], ['breaking']]);
  });

  // Written by hand or by another library: `t` closes its objects and gives a node one type.
  test.each([
    [
      'two open objects, each asking for its own member',
      { ...object({ a: STRING }, ['a']), additionalProperties: true },
      { ...object({ b: STRING }, ['b']), additionalProperties: true },
    ],
    [
      'a node of two types beside one of them',
      { type: ['object', 'string'] },
      object({ a: STRING }),
    ],
  ])('%s: swapped, not judged', (_name, one, other) => {
    expect(kinds({ anyOf: [one, other] }, { anyOf: [other, one] })).toEqual([
      ['breaking'],
      ['breaking'],
    ]);
  });

  test('a list inside a value is ordered: it is the value', () => {
    expect(kinds({ const: [1, 2] }, { const: [2, 1] })[0]).toContain('breaking');
    expect(kinds({ enum: [[1, 2]] }, { enum: [[2, 1]] })[1]).toContain('breaking');
  });
});

describe('unit · a tagged union', () => {
  const card = (extra: Record<string, unknown> = {}, required: string[] = []) =>
    object({ kind: { const: 'card' }, last4: STRING, ...extra }, ['kind', 'last4', ...required]);
  const iban = object({ kind: { const: 'iban' }, bank: STRING }, ['kind', 'bank']);
  const cash = object({ kind: { const: 'cash' } }, ['kind']);

  test('a member of one variant is named under its tag', () => {
    const before = { anyOf: [card(), iban] };
    expect(output(before, { anyOf: [iban, card({ brand: STRING })] })).toEqual([
      ['additive', 'output[kind=card].brand', 'member added'],
    ]);
    expect(input(before, { anyOf: [iban, card({ brand: STRING }, ['brand'])] })).toEqual([
      ['breaking', 'input[kind=card].brand', 'required member added'],
    ]);
  });

  test('a variant added breaks a reader, one removed breaks a sender', () => {
    const two = { anyOf: [card(), iban] };
    const three = { anyOf: [card(), iban, cash] };
    expect(output(two, three)).toEqual([['breaking', 'output[kind=cash]', 'variant added']]);
    expect(input(two, three)).toEqual([['additive', 'input[kind=cash]', 'variant added']]);
    expect(input(three, two)).toEqual([['breaking', 'input[kind=cash]', 'variant removed']]);
  });

  // `'b' in value` is how a reader tells these apart, so a member gained by one can turn it into
  // the other: no tag, no verdict. A tag that may be left out, or that two variants share, is none.
  test.each([
    ['no tag', {}, {}, []],
    ['an optional tag', { kind: { const: 'a' } }, { kind: { const: 'b' } }, []],
    ['a shared tag', { kind: { const: 'a' } }, { kind: { const: 'a' } }, ['kind']],
  ])('%s: a member that moved in one variant is not judged for a reader', (_n, a, b, tag) => {
    const other = object({ ...b, b: STRING }, tag);
    const one = object({ ...a, a: STRING }, tag);
    const more = object({ ...a, a: STRING, b: { type: 'integer' } }, tag);
    for (const [before, after] of [
      [one, more],
      [more, one],
    ]) {
      const changes = output({ anyOf: [before, other] }, { anyOf: [other, after] });
      expect(changes.map(([kind]) => kind)).toContain('breaking');
    }
    // Both in one: a value may hold what told them apart, twice.
    const both = object({ ...a, a: STRING, b: STRING }, tag);
    expect(output({ anyOf: [one, other] }, both).map(([kind]) => kind)).toContain('breaking');
  });

  test('one variant split in two is not paired with either half', () => {
    const of = (kinds: string[], x: unknown) => object({ kind: { enum: kinds }, x }, ['kind', 'x']);
    const rest = of(['c'], STRING);
    const whole = { anyOf: [of(['a', 'b'], STRING), rest] };
    const halves = { anyOf: [of(['a'], STRING), of(['b'], { type: 'integer' }), rest] };
    expect(output(whole, halves).map(([kind]) => kind)).toContain('breaking');
    expect(input(whole, halves).map(([kind]) => kind)).toContain('breaking');
  });

  test('a rule on a nested union holds for each of its variants, and for no other', () => {
    const rule = { 'x-ultimate-refinements': [{ name: 'r', message: 'r' }] };
    const inner = { anyOf: [STRING, { type: 'object' }] };
    const [free, ruled] = [{ anyOf: [inner, NULL] }, { anyOf: [{ ...inner, ...rule }, NULL] }];
    expect(input(free, ruled)).toEqual([['breaking', 'input', 'rule added: "r"']]);
    expect(input(ruled, free)).toEqual([['additive', 'input', 'rule removed: "r"']]);
  });

  test('a listed value its own type refuses is not a value of the union', () => {
    const text = { type: ['string', 'null'] };
    const before = { anyOf: [{ const: 1 }, text] };
    const after = { anyOf: [{ ...STRING, enum: ['a', 1] }, text] };
    expect(input(before, after).map(([kind]) => kind)).toEqual(['breaking']);
  });
});
