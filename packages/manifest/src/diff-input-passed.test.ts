// What 33.2.0 let through on an input is let through on 33.x, and nothing else is on that ground:
// a verdict gets no stricter in a minor, and a break it refused is never talked down to a warning.

import { describe, expect, test } from 'bun:test';
import { type AnySchema, t, toJsonSchema } from '@ultimat3/schema';
import { diffInput, diffPayload } from './diff-input';

const published = (schema: AnySchema): unknown =>
  JSON.parse(JSON.stringify(toJsonSchema(t.object({ at: schema }))));
const told = (before: unknown, after: unknown) =>
  diffInput('p', before, after).map(({ kind, path, detail, deferred }) => [
    deferred === true ? 'deferred' : kind,
    path,
    detail,
  ]);
const kinds = (before: unknown, after: unknown) => [
  ...new Set(told(before, after).map(([kind]) => kind)),
];

const SHARED = 'a value that holds it may be read by another variant of the union now';

describe('unit · an enum that only grew passed 33.2.0', () => {
  const by = (first: AnySchema) =>
    t.union(t.object({ to: first }), t.object({ to: t.literal('team'), id: t.string }));

  test('grown into the word of another variant it is said, by the word and its member', () => {
    const [before, after] = [by(t.enum(['all'])), by(t.enum(['all', 'team']))].map(published);
    expect(told(before, after)).toEqual([
      ['additive', 'p.at.to', 'value added: "team"'],
      ['deferred', 'p.at', `"team" added at p.at.to; ${SHARED}`],
    ]);
  });

  test('one list two variants share, a union inside one of them', () => {
    const step = (codes: readonly [string, ...string[]]) =>
      published(
        t.union(
          t.object({ send: by(t.enum(codes)) }),
          t.object({ copy: t.enum(codes), send: t.string.optional() }),
        ),
      );
    const [before, after] = [step(['all']), step(['all', 'team'])];
    expect(kinds(before, after)).toEqual(['deferred']);
    expect(diffPayload('p', before, after).map(({ kind }) => kind)).not.toContain('breaking');
  });

  test('the words are the ones below the member that moved, and no sibling’s', () => {
    const words = (more: boolean) => t.enum(more ? ['all', 'team'] : ['all']);
    // `tone` starts as `to` does, and is another member.
    const of = (at: (more: boolean) => AnySchema) => {
      const [before, after] = [false, true].map((more) =>
        published(t.object({ to: at(more), tone: t.enum(more ? ['a', 'b'] : ['a']) })),
      );
      return told(before, after).filter(([kind]) => kind === 'deferred');
    };
    const note = (member: string) => `"team" added at p.at.${member}; ${SHARED}`;
    expect(of((more) => by(words(more)))).toEqual([['deferred', 'p.at.to', note('to.to')]]);
    expect(of((more) => t.array(by(words(more))))).toEqual([
      ['deferred', 'p.at.to[]', note('to[].to')],
    ]);
    const lists = (more: boolean) => t.union(t.array(words(more)), t.array(t.literal('team')));
    expect(of(lists)).toEqual([['deferred', 'p.at.to', note('to[]')]]);
    expect(of((more) => t.record(by(words(more))))).toEqual([
      ['deferred', 'p.at.to.*', note('to.to')],
    ]);
    // A variant is named in the path of a change, and in no list's.
    const tagged = (more: boolean) =>
      t.union(
        t.object({ kind: t.literal('a'), who: by(words(more)) }),
        t.object({ kind: t.literal('b') }),
      );
    expect(of(tagged)).toEqual([['deferred', 'p.at.to[kind=a].who', note('to.who.to')]]);
  });

  test('a word nobody else reads is additive, and no warning', () => {
    const words = (...list: [string, ...string[]]) => published(t.union(t.enum(list), t.number));
    expect(kinds(words('a'), words('a', 'b'))).toEqual(['additive']);
    expect(kinds(words('a'), words('a', '1'))).toEqual(['additive', 'deferred']);
  });

  test.each<[string, AnySchema]>([
    ['a word lost', by(t.enum(['all']))],
    ['a word lost for another', by(t.enum(['all', 'staff']))],
    ['a word gained, and null beside it', by(t.enum(['all', 'team', 'staff'])).nullable()],
  ])('%s: refused before, and refused now', (_name, after) => {
    expect(kinds(published(by(t.enum(['all', 'team']))), published(after))).toContain('breaking');
  });
});

// `t` writes no reference; another library's schema may, and its document is compared all the same.
describe('unit · a schema that refers to itself', () => {
  const tree = (more: object, words = ['a']) => ({
    type: 'object',
    properties: { kids: { type: 'array', items: { $ref: '#' } }, kind: { enum: words }, ...more },
    required: ['kids'],
    additionalProperties: false,
  });

  test('a member that may be left out now passed too', () => {
    const loose = { ...tree({}), required: [] };
    expect(kinds(tree({}), loose)).toEqual(['additive']);
    expect(kinds(loose, tree({}))).toEqual(['breaking']);
  });

  test('an optional member, or a list in another order, passed and passes', () => {
    expect(told(tree({}), tree({ note: { type: 'string' } }))).toEqual([
      ['additive', 'p', 'gained optional members'],
    ]);
    expect(told(tree({}, ['a', 'b']), tree({}, ['b', 'a']))).toEqual([]);
  });

  test('a list that grew was refused, and is', () => {
    expect(kinds(tree({}), tree({}, ['a', 'b']))).toEqual(['breaking']);
  });
});
