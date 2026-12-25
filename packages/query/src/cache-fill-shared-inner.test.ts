// Single responsibility: how often a page of cached widgets, a tag each, reads the one query they all
// ask. 33.2.0 read it once a page, and so does this: a widget takes an answer read since its own tag
// was last busted, and "since when is that known" differs from tag to tag.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  declareTags,
  invalidateTags,
  isolateDeclaredTags,
  isolateTiers,
  lruTier,
  registerTier,
  resetTiers,
  tag,
} from '@ultimat3/cache';
import { type Ctx, ctxOf, runWithContext, systemClock, useContext } from '@ultimat3/core';
import { readOnce, readThrough } from './cache';
import { sharedTier } from './shared-tier-fixture';

const WIDGETS = 20;
const names = Array.from({ length: WIDGETS }, (_, n) => `widget${String(n)}`);
const restoreTags = isolateDeclaredTags();
const others = Array.from({ length: 80 }, (_, n) => `other${String(n)}`);
declareTags(['org', ...names, ...others]);
const tags = names.map((name) => tag(name));
const ORG = tag('org');
let restoreTiers: (() => void) | undefined;

let v = 0;
let reads = 0;
const org = async (): Promise<number> => {
  reads += 1;
  const read = v;
  await new Promise((resolve) => setTimeout(resolve, 0));
  return read;
};

let at = 0;
let clock = { ...systemClock, now: () => new Date(at) };
const inRequest = <T>(work: (ctx: Ctx) => Promise<T>): Promise<T> => {
  const ctx = ctxOf({ clock });
  return runWithContext(ctx, () => work(useContext()));
};

type Inner = (ctx: Ctx, reader: string) => Promise<number>;
const uncached: Inner = (ctx, reader) => readOnce(ctx, `org:${reader}`, org);
const cachedToo: Inner = (ctx, reader) => readThrough(ctx, `org:${reader}`, 300_000, org, [ORG]);

const widget = (ctx: Ctx, reader: string, inner: Inner, n: number) =>
  readThrough(ctx, `w:${reader}:${String(n)}`, 300_000, () => inner(ctx, reader), [tags[n] ?? ORG]);
const together = (reader: string, inner: Inner) =>
  inRequest((ctx) => Promise.all(names.map((_, n) => widget(ctx, reader, inner, n))));
const oneByOne = (reader: string, inner: Inner) =>
  inRequest(async (ctx) => {
    const seen: number[] = [];
    for (const n of names.keys()) seen.push(await widget(ctx, reader, inner, n));
    return seen;
  });

const bust = (which: typeof tags) => inRequest(() => invalidateTags(which));
/** What `page` reads `org`, and that every widget of it shows the value the table holds. */
const readsOf = async (page: Promise<number[]>): Promise<number> => {
  reads = 0;
  expect(new Set(await page)).toEqual(new Set([v]));
  return reads;
};

beforeEach(() => {
  restoreTiers = isolateTiers();
  resetTiers();
  registerTier(lruTier());
  at = Date.parse('2026-12-24T10:00:00Z');
  // A clock of its own is a ladder of its own: nothing is known of any tag yet.
  clock = { ...clock };
  v = 0;
});
afterEach(() => restoreTiers?.());
afterAll(restoreTags);

describe.each([
  ["this process'", undefined],
  ['a shared', sharedTier],
] as const)('in %s tier', (_, shared) => {
  beforeEach(() => {
    if (shared !== undefined) registerTier(shared({ atOnce: true }));
  });

  describe.each([
    ['an uncached query', uncached],
    ['a cached one', cachedToo],
  ] as const)('over %s', (__, inner) => {
    test('started together: once, but for the first page of the process', async () => {
      expect(await readsOf(together('a', inner))).toBeLessThanOrEqual(2);
      expect(await readsOf(together('b', inner))).toBe(1);
      v += 1;
      await bust([tags[3] ?? ORG]);
      // The one busted is newer than what the page reads first, when the page began with another.
      expect(await readsOf(together('c', inner))).toBeLessThanOrEqual(2);
      v += 1;
      await bust(tags);
      expect(await readsOf(together('d', inner))).toBeLessThanOrEqual(2);
    });

    test('one by one: once, but for the first page of the process', async () => {
      await oneByOne('a', inner);
      expect(await readsOf(oneByOne('b', inner))).toBe(1);
      v += 1;
      await bust([tags[3] ?? ORG]);
      expect(await readsOf(oneByOne('c', inner))).toBeLessThanOrEqual(2);
      v += 1;
      await bust(tags);
      expect(await readsOf(oneByOne('d', inner))).toBe(1);
      // Nobody came for a while: what was known of the tags is too old, of all of them at once.
      at += 60_000;
      expect(await readsOf(oneByOne('e', inner))).toBe(1);
    });
  });
});

test('of a hundred tags whose time is over, the sixty-four used last are asked about together', async () => {
  const shared = sharedTier({ atOnce: true });
  let asked = 0;
  registerTier({
    ...shared,
    fence: (scope) => {
      asked += 1;
      return shared.fence?.(scope) ?? Promise.reject(new TypeError('no fence'));
    },
  });
  await oneByOne('a', uncached);
  await inRequest(async (ctx) => {
    for (const name of others) await readThrough(ctx, name, 300_000, org, [tag(name)]);
  });
  // Known longest, and used last.
  await oneByOne('b', uncached);
  at += 60_000;
  asked = 0;
  expect(await readsOf(oneByOne('c', uncached))).toBe(1);
  // One for each entry's own fill, and the sixty-four.
  expect(asked).toBe(WIDGETS + 64);
});
