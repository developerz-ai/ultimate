// How samples become a list of functions, on samples written by hand: which share a function gets in
// a real run is the machine's to say, how it is worked out is not.

import type { SamplingProfileStackTraces } from 'bun:jsc';
import { describe, expect, test } from 'bun:test';
import { hottestFrames } from './cmd-profile-frames';

const ROOT = '/srv/app';
const UNKNOWN_LINE = 4_294_967_295;

type Frame = SamplingProfileStackTraces['traces'][number]['frames'][number];
const frame = (name: string, file: string, line: number): Frame =>
  ({ name, sourceURL: file, line }) as unknown as Frame;

const draw = (line: number) => frame('draw', `${ROOT}/apps/web/page.tsx`, line);
const load = frame('load', `${ROOT}/apps/web/load.ts`, 7);
const parse = frame('parse', '', UNKNOWN_LINE);
const other = frame('draw', '/opt/lib/draw.js', 1);

/** One sample a stack, the innermost frame first. */
const sampled = (...stacks: readonly (readonly Frame[])[]): SamplingProfileStackTraces =>
  ({
    interval: 0.001,
    traces: stacks.map((frames, at) => ({ timestamp: at, frames })),
  }) as unknown as SamplingProfileStackTraces;

describe('unit · the frames of a profile', () => {
  test('self is the innermost frame, total the whole stack, a recursion counted once a sample', () => {
    const { samples, intervalMicros, hottest } = hottestFrames(
      sampled([draw(3), draw(3), load], [draw(5), load], [draw(5), draw(3), load], [load]),
      ROOT,
      5,
    );
    expect([samples, intervalMicros]).toEqual([4, 1_000]);
    expect(hottest).toEqual([
      { name: 'draw', file: 'apps/web/page.tsx', line: 5, self: 3, total: 3, selfPercent: 75 },
      { name: 'load', file: 'apps/web/load.ts', line: 7, self: 1, total: 4, selfPercent: 25 },
    ]);
  });

  test('a whole percent of every sample, and one name in two files is two functions', () => {
    const { hottest } = hottestFrames(sampled([draw(3)], [other], [draw(3)]), ROOT, 5);
    expect(hottest.map(({ file, selfPercent }) => [file, selfPercent])).toEqual([
      ['apps/web/page.tsx', 67],
      ['/opt/lib/draw.js', 33],
    ]);
  });

  test('no more than asked for, ties by total and then by name, a frame with no source is native', () => {
    const { hottest } = hottestFrames(sampled([parse, load], [load], [draw(3)]), ROOT, 2);
    expect(hottest.map(({ name, file, line }) => [name, file, line])).toEqual([
      ['load', 'apps/web/load.ts', 7],
      ['draw', 'apps/web/page.tsx', 3],
    ]);
    expect(hottestFrames(sampled([parse]), ROOT, 2).hottest).toMatchObject([
      { name: 'parse', file: 'native', line: null },
    ]);
  });

  test('no sample is no function, and no division by nothing', () => {
    expect(hottestFrames(sampled(), ROOT, 5)).toMatchObject({ samples: 0, hottest: [] });
  });
});
