// What the schemas do not say and the wire does: which values the typed client hands over as a
// `Date`, and which variant of a union reads a value that fits two. Built with `t`, so a case is
// what an author writes; `packages/cli/src/verify-contract-wire.test.ts` sends the same over HTTP.

import { describe, expect, test } from 'bun:test';
import { type AnySchema, t, toJsonSchema } from '@ultimat3/schema';
import { diffInput, diffPayload } from './diff-input';
import { diffOutput } from './diff-rows';

const published = (schema: AnySchema): unknown =>
  JSON.parse(JSON.stringify(toJsonSchema(t.object({ at: schema }))));
const kindsOf = (changes: readonly { readonly kind: string }[]): string[] => [
  ...new Set(changes.map((change) => change.kind)),
];
const input = (before: AnySchema, after: AnySchema) =>
  kindsOf(diffInput('p', published(before), published(after)));
const output = (before: AnySchema, after: AnySchema) =>
  kindsOf(diffOutput('p', published(before), published(after)));

describe('unit · an instant is a Date to the typed client, never the text beside it', () => {
  const text = t.string;
  test.each<[string, AnySchema, AnySchema]>([
    ['a text', text, t.date],
    ['a nullable text', text.nullable(), t.date.nullable()],
    ['the items of a list', t.array(text), t.array(t.date)],
    ['the values of a record', t.record(text), t.record(t.date)],
    ['any value', t.json(), t.date],
    ['any value, for an object holding one', t.json(), t.object({ on: t.array(t.date) })],
    ['a text, as one of two variants', text, t.union(t.date, text)],
    ['a text, as the last of two variants', text, t.union(text, t.date)],
  ])('%s: gained or lost, it breaks a reader', (_name, plain, dated) => {
    expect(output(plain, dated)).toContain('breaking');
    expect(output(dated, plain)).toContain('breaking');
  });

  test('the words name it, and a new member of that kind is only a member', () => {
    expect(diffOutput('p', published(t.string), published(t.date))).toEqual([
      { kind: 'breaking', path: 'p.at', detail: 'type string -> date-time' },
    ]);
    const [before, after] = [t.object({}), t.object({ on: t.date })];
    expect(output(before, after)).toEqual(['additive']);
  });

  test('a sender writes text either way, so an input that opens up to any text is wider', () => {
    expect(input(t.date, t.string)).toEqual(['additive']);
    expect(input(t.date, t.json())).toEqual(['additive']);
    expect(input(t.string, t.date)).toContain('breaking');
  });
});

// Which variant reads a value is not worked out. An order is free where no value can fit two of them,
// and that is asked in the plainest way there is; everything else counts as breaking.
describe('unit · the variants of an untagged union are in an order', () => {
  const full = t.object({ id: t.string, note: t.string.optional() });
  const bare = t.object({ id: t.string });
  // The rule is the union's own, and leaves with it when the union is taken apart.
  const ruled = t.object({
    c: t
      .union(t.string, t.number)
      .refine({ name: 'not-no', message: 'not no', check: (value) => value !== 'no' }),
  });
  const kept = ruled.extend({ note: t.string.optional() });
  const cut = kept.extend({ c: t.string.optional() }).omit('note');

  test.each<[string, AnySchema, AnySchema]>([
    ['two objects swapped', t.union(full, bare), t.union(bare, full)],
    ['an object put in front', full, t.union(bare, full)],
    ['a date and a text swapped', t.union(t.date, t.string), t.union(t.string, t.date)],
    ['a number and a date swapped', t.union(t.number, t.date), t.union(t.date, t.number)],
    [
      'two lists swapped',
      t.union(t.array(t.uuid), t.array(full)),
      t.union(t.array(full), t.array(t.uuid)),
    ],
    ['any value and an object swapped', t.union(t.json(), full), t.union(full, t.json())],
    [
      'swapped one level down',
      t.union(t.object({ x: t.union(full, bare) }), t.number),
      t.union(t.number, t.object({ x: t.union(bare, full) })),
    ],
    ['one of two objects left', t.union(full, bare), bare],
    [
      'an empty object that left',
      t.union(t.object({ a: t.number.optional() }), t.object({})),
      t.object({ a: t.number.optional() }),
    ],
    ['behind one whose own union has a rule', t.union(ruled, kept, cut), t.union(ruled, cut, kept)],
    [
      'a member a sibling declares, one level down',
      t.union(t.object({ to: bare }), t.object({ to: t.object({ id: t.string, tag: t.string }) })),
      t.union(
        t.object({ to: t.object({ id: t.string, tag: t.string.optional() }) }),
        t.object({ to: t.object({ id: t.string, tag: t.string }) }),
      ),
    ],
    [
      'a member a sibling declares, in a list',
      t.union(t.object({ l: t.array(bare) }), t.object({ l: t.array(full) })),
      t.union(t.object({ l: t.array(full) }), t.object({ l: t.array(full), x: t.string })),
    ],
  ])('%s: another one may read a value now', (_name, before, after) => {
    expect(input(before, after)).toContain('breaking');
    expect(output(before, after)).toContain('breaking');
  });

  // `?at=1` and a form field are text: the first variant that can turn it into its own kind has it,
  // and a list takes any text there is, whatever its items are.
  test.each<[string, AnySchema, AnySchema]>([
    ['a number and a boolean swapped', t.union(t.number, t.boolean), t.union(t.boolean, t.number)],
    ['a number and a text swapped', t.union(t.number, t.string), t.union(t.string, t.number)],
    ['a text beside a number', t.number, t.union(t.number, t.string)],
    ['a numeral among the words', t.number, t.union(t.number, t.enum(['all', '10']))],
    ['any value for a number', t.number, t.json()],
    ['a list ahead of a number', t.number, t.union(t.array(t.enum(['a'])), t.number)],
    ['a list ahead of a date', t.date, t.union(t.array(t.enum(['a'])), t.date)],
    [
      'a boolean and a list swapped',
      t.union(t.boolean, t.array(t.enum(['a']))),
      t.union(t.array(t.enum(['a'])), t.boolean),
    ],
  ])('%s: not shown to be read as it was in a URL', (_name, before, after) => {
    expect(input(before, after)).toContain('breaking');
  });

  test.each<[string, AnySchema, AnySchema]>([
    ['a number and a text', t.union(t.number, t.string), t.union(t.string, t.number)],
    ['a uuid and an email', t.union(t.uuid, t.email), t.union(t.email, t.uuid)],
    ['a list and a number', t.union(t.array(full), t.number), t.union(t.number, t.array(full))],
    [
      'two objects a tag tells apart',
      t.union(full.extend({ kind: t.literal('a') }), bare.extend({ kind: t.literal('b') })),
      t.union(bare.extend({ kind: t.literal('b') }), full.extend({ kind: t.literal('a') })),
    ],
  ])('%s, swapped: no value fits both, or it is handed on as it came', (_name, before, after) => {
    expect(output(before, after)).toEqual([]);
    expect(diffPayload('p', published(before), published(after))).toEqual([]);
  });

  test('two objects a sender can tell apart: each asks for a member the other has not', () => {
    const [flag, size] = [t.object({ on: t.boolean }), t.object({ size: t.number })];
    expect(input(t.union(flag, size), t.union(size, flag))).toEqual([]);
    expect(input(full, t.union(full, t.object({ code: t.number })))).toEqual(['additive']);
    // A handler may still answer both members, and then the first of the two is what is read.
    expect(output(t.union(flag, size), t.union(size, flag))).toContain('breaking');
    // Asking on one side is not enough, nor is a record, which has every name.
    expect(input(t.union(flag, bare), t.union(flag, bare, t.object({})))).toContain('breaking');
    const names = t.record(t.boolean);
    expect(input(t.union(flag, names), t.union(names, flag))).toContain('breaking');
  });

  test('a nullable date that opens up to any text is one variant retyped', () => {
    expect(input(t.date.nullable(), t.string.nullable())).toEqual(['additive']);
    expect(input(t.string.nullable(), t.date.nullable())).toContain('breaking');
  });

  test('a word beside a number is additive, and what left takes its reading with it', () => {
    expect(input(t.number, t.union(t.number, t.literal('all')))).toEqual(['additive']);
    expect(input(full, t.union(full, t.date))).toEqual(['additive']);
    expect(output(t.union(t.string, t.boolean), t.string)).toEqual(['additive']);
  });

  test('a word another variant takes may be read by that one now', () => {
    const by = (...words: [string, ...string[]]) =>
      t.union(t.object({ to: t.enum(words) }), t.object({ to: t.literal('team'), id: t.string }));
    const told = diffInput('p', published(by('all')), published(by('all', 'team')));
    expect(told.map(({ kind, path }) => [kind, path])).toEqual([
      ['additive', 'p.at.to'],
      ['breaking', 'p.at'],
    ]);
    expect(input(by('all'), by('all', 'staff'))).toEqual(['additive']);
  });

  test('a variant that stands where it stood and says what it said is no change', () => {
    const said = (text: string) => t.union(full.describe(text), bare);
    expect(input(said('one'), said('two'))).toEqual(['internal']);
    expect(output(said('one'), said('two'))).toEqual(['internal']);
  });
});

describe('unit · one variant of several that moved is told as that move', () => {
  test('a bound, a member: never "a variant added"', () => {
    const bare = t.object({ id: t.string });
    const [flag, size] = [t.object({ on: t.boolean }), t.object({ size: t.number })];
    const some = (max: number) => t.union(t.string.max(max), t.uuid);
    expect(diffInput('p', published(some(3)), published(some(9)))).toEqual([
      { kind: 'additive', path: 'p.at', detail: 'maxLength 3 -> 9' },
    ]);
    const wider = size.extend({ unit: t.string.optional() });
    expect(diffInput('p', published(t.union(flag, size)), published(t.union(flag, wider)))).toEqual(
      [{ kind: 'additive', path: 'p.at.unit', detail: 'member added' }],
    );
    // Where the order is not free the move is named all the same, beside why it is refused.
    const last = t.object({ on: t.boolean, more: t.string.optional() });
    const told = diffOutput('p', published(t.union(flag, bare)), published(t.union(last, bare)));
    expect(told.map(({ kind, path }) => [kind, path])).toEqual([
      ['additive', 'p.at.more'],
      ['breaking', 'p.at'],
    ]);
  });
});
