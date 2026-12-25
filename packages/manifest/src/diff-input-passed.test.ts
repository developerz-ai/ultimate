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
      ['additive', 'p', 'input gained optional members'],
    ]);
    expect(told(tree({}, ['a', 'b']), tree({}, ['b', 'a']))).toEqual([]);
  });

  test('a list that grew was refused, and is', () => {
    expect(kinds(tree({}), tree({}, ['a', 'b']))).toEqual(['breaking']);
  });
});
