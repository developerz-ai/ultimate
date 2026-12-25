// The work one comparison takes, counted and never timed: `steps` is each pair of nodes that had to
// be looked at. A document of nested blocks is where every pair above asked again about the same
// pair below: 68 kB of one took 42 seconds.

import { describe, expect, test } from 'bun:test';
import { type AnySchema, t, toJsonSchema } from '@ultimat3/schema';
import { diffSchema } from './diff-schema';
import type { SchemaDirection } from './diff-schema-walk';
import { newWork } from './diff-schema-walk';

/** `arms` kinds of block, each holding a list of blocks one level down, a text at the bottom. */
const blocks = (arms: number, depth: number, max: number): AnySchema => {
  if (depth === 0) return t.string.max(max);
  const [first = t.string, ...rest] = Array.from({ length: arms }, (_, at) =>
    t.object({ [`b${at}`]: t.string, children: t.array(blocks(arms, depth - 1, max)) }),
  );
  return t.union(first, ...rest);
};
const published = (arms: number, depth: number, max: number): unknown =>
  JSON.parse(JSON.stringify(toJsonSchema(t.object({ body: blocks(arms, depth, max) }))));

describe('unit · the work grows with what a document says, not with how often it says it', () => {
  test.each<[SchemaDirection]>([['input'], ['output']])('%s: nested untagged blocks', (side) => {
    const steps = (arms: number, depth: number): number => {
      const work = newWork();
      const changes = diffSchema(
        'p',
        published(arms, depth, 100),
        published(arms, depth, 200),
        side,
        work,
      );
      // A sender can tell the blocks apart. For a reader every one of them moved, and none is named.
      const detail =
        side === 'input'
          ? 'maxLength 100 -> 200'
          : '`anyOf` changed; not judged, so counted as breaking';
      expect(changes.map((change) => change.detail)).toEqual([detail]);
      return work.steps;
    };
    // Four times the document per level, and one level's worth of work more for it.
    const [three, four] = [steps(4, 3), steps(4, 4)];
    expect(four).toBeLessThan(three * 1.5);
    expect(four).toBeLessThan(1_000);
  });

  // Each value of one list was held against each of the other: two lists of 2,000 took 8 million
  // readings. An `enum` may list objects, so a value can count how often it is read.
  test('a long list of values is read a few times, not once per value of the other', () => {
    const reads = (length: number): number => {
      let count = 0;
      const value = (at: number): object => ({
        get at() {
          count += 1;
          return at;
        },
      });
      const list = (from: number) => ({
        enum: Array.from({ length }, (_, at) => value(from + at)),
      });
      const changes = diffSchema('p', list(0), list(1), 'input');
      expect(changes.map((change) => change.detail)).toEqual([
        `value added: {"at":${length}}`,
        'value removed: {"at":0}',
      ]);
      return count;
    };
    expect(reads(400)).toBeLessThan(reads(200) * 2.5);
  });
});
