// `t` writes no reference; another library's schema may, and its document is compared all the same.
// Nothing in it can be read alone, so all but two answers are `not judged`, which is breaking.

import { describe, expect, test } from 'bun:test';
import { diffInput, diffPayload } from './diff-input';
import { diffOutput } from './diff-rows';

const tree = (more: object, words = ['a'], required = ['kids']) => ({
  type: 'object',
  properties: { kids: { type: 'array', items: { $ref: '#' } }, kind: { enum: words }, ...more },
  required,
  additionalProperties: false,
});
const NOTE = { note: { type: 'string' } };
const OPTIONAL = { kind: 'additive', path: 'p', detail: 'input gained optional members' } as const;
const UNJUDGED = {
  kind: 'breaking',
  path: 'p',
  detail: '`$ref` changed; not judged, so counted as breaking',
} as const;

describe('unit · a schema that refers to itself', () => {
  test('one more optional member, or one that may be left out now, refuses nobody', () => {
    for (const diff of [diffInput, diffPayload]) {
      expect(diff('p', tree({}), tree(NOTE))).toEqual([OPTIONAL]);
      expect(diff('p', tree({}), tree({}, ['a'], []))).toEqual([OPTIONAL]);
    }
  });

  test('a list in another order says the same, to a sender and to a reader', () => {
    const [before, after] = [tree({}, ['a', 'b']), tree({}, ['b', 'a'])];
    expect(diffInput('p', before, after)).toEqual([]);
    expect(diffOutput('p', before, after)).toEqual([]);
  });

  test.each([
    ['a member newly owed', tree({}), tree(NOTE, ['a'], ['kids', 'note'])],
    ['a member that is owed now', tree({}, ['a'], []), tree({})],
    ['a member gone', tree(NOTE), tree({})],
    ['a member retyped', tree(NOTE), tree({ note: { type: 'number' } })],
    ['a list that grew', tree({}), tree({}, ['a', 'b'])],
    [
      'an open object, which took the member as anything',
      { ...tree({}), additionalProperties: true },
      { ...tree(NOTE), additionalProperties: true },
    ],
  ])('%s is not judged', (_name, before, after) => {
    expect(diffInput('p', before, after)).toEqual([UNJUDGED]);
  });

  test('a reader is told of another member as of anything else: not judged', () => {
    expect(diffOutput('p', tree({}), tree(NOTE))).toEqual([UNJUDGED]);
  });
});
