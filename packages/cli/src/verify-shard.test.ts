// `x verify --shard i/n`: refusals first, then the split's two promises — deterministic, and n
// shards are the corpus exactly once.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API; mkdtemp/rm own the fixture directory.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { readShard } from './cmd-verify';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import { thrownBy } from './thrown-by-fixture';
import {
  assertShardable,
  corpusHash,
  costBy,
  parseShard,
  readTimings,
  shardFiles,
  VerifyShardInvalidError,
} from './verify-shard';

const corpus = Array.from({ length: 23 }, (_, i) => `pkg/f${String(i).padStart(2, '0')}.test.ts`);

describe('unit · --shard refusals', () => {
  test('a spec that is not i/n, or names a shard outside 1..n, is X_VERIFY_SHARD_INVALID', () => {
    for (const raw of ['3', '0/4', '5/4', 'a/b', '1/0', '-1/3', '']) {
      expect(thrownBy(() => parseShard(raw)).code).toBe('X_VERIFY_SHARD_INVALID');
    }
    expect(thrownBy(() => parseShard('5/4')).fix).toContain('--shard 4/4');
    // Declared beside the parser that raises it, never in a file split off for size.
    expect(() => parseShard('3')).toThrow(VerifyShardInvalidError);
  });

  test('every refusal is spelled for the entry that raised it', () => {
    // The codes are shipped; only the command the fix names follows the caller.
    const root = 'bun run verify';
    expect(thrownBy(() => parseShard('x', root)).fix).toBe(
      'bun run verify --only unit --shard 1/4 --json',
    );
    expect(thrownBy(() => parseShard('x', root)).cause).toStartWith('bun run verify --shard: ');
    expect(thrownBy(() => parseShard('5/4', root)).fix).toBe(
      'bun run verify --only unit --shard 4/4 --json',
    );
    expect(thrownBy(() => assertShardable(undefined, root)).fix).toBe(
      'bun run verify --only unit --shard 1/4 --json',
    );
    expect(thrownBy(() => assertShardable(['unit', 'lint'], root)).fix).toBe(
      'bun run verify --only unit --shard 1/4 --json',
    );
    expect(thrownBy(() => assertShardable(['lint'], root)).fix).toBe(
      'bun run verify --only lint --json',
    );
    // And an app, which passes nothing, still reads `x verify`.
    expect(thrownBy(() => parseShard('x')).fix).toBe('x verify --only unit --shard 1/4 --json');
    expect(thrownBy(() => assertShardable(['lint'])).fix).toBe('x verify --only lint --json');
  });

  test('a shard without --only, or over a step that runs no test files, is refused naming it', () => {
    expect(thrownBy(() => assertShardable(undefined)).code).toBe('X_VERIFY_SHARD_INVALID');
    const static_ = thrownBy(() => assertShardable(['unit', 'lint']));
    expect(static_.code).toBe('X_VERIFY_SHARD_INVALID');
    expect(static_.cause).toContain('lint cannot be split');
    expect(static_.fix).toBe('x verify --only unit --shard 1/4 --json');
    expect(thrownBy(() => assertShardable(['drift'])).fix).toBe('x verify --only drift --json');
    expect(() => assertShardable(['unit', 'contract', 'job'])).not.toThrow();
  });

  // Serial within a runner, splittable across runners: each CI runner starts its own services,
  // so one runner's replication slot and browser are never another's.
  test('live and e2e split by file like the parallel suites', () => {
    expect(() => assertShardable(['live'])).not.toThrow();
    expect(() => assertShardable(['e2e'])).not.toThrow();
  });

  test('the command refuses before anything runs: --timings alone, --shard without --only', async () => {
    const args = (argv: string[]) => parseArgs(['verify', ...argv], SPECS);
    const noShard = await readShard(args(['--timings', 't.json']), undefined).catch((e) => e);
    expect(noShard.code).toBe('X_VERIFY_SHARD_INVALID');
    const noOnly = await readShard(args(['--shard', '1/2']), undefined).catch((e) => e);
    expect(noOnly.code).toBe('X_VERIFY_SHARD_INVALID');
    expect(await readShard(args(['--shard', '2/3']), ['unit'])).toEqual({ index: 2, total: 3 });
  });

  test('a timings file that is missing or not an object is refused, never ignored', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-timings-'));
    try {
      expect((await readTimings(join(dir, 'nope.json')).catch((e) => e)).code).toBe(
        'X_VERIFY_SHARD_INVALID',
      );
      writeFileSync(join(dir, 'bad.json'), '[1,2]');
      expect((await readTimings(join(dir, 'bad.json')).catch((e) => e)).code).toBe(
        'X_VERIFY_SHARD_INVALID',
      );
      writeFileSync(join(dir, 'ok.json'), '{"a.test.ts": 12}');
      expect(await readTimings(join(dir, 'ok.json'))).toEqual({ 'a.test.ts': 12 });
      // Bun's own --update-timings shape.
      writeFileSync(join(dir, 'bun.json'), '{"version":1,"files":{"a.test.ts": 7}}');
      expect(await readTimings(join(dir, 'bun.json'))).toEqual({ 'a.test.ts': 7 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('unit · the split', () => {
  test('n shards cover the corpus exactly once, round-robin over the sorted list', () => {
    const shards = [1, 2, 3, 4].map((index) => shardFiles(corpus, { index, total: 4 }));
    const all = shards.flatMap((shard) => shard.files);
    expect(all.sort()).toEqual([...corpus].sort());
    expect(new Set(all).size).toBe(corpus.length);
    expect(shards[0]?.files.slice(0, 2)).toEqual(['pkg/f00.test.ts', 'pkg/f04.test.ts']);
    // Sizes differ by at most one.
    const sizes = shards.map((shard) => shard.files.length);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
  });

  test('discovery order cannot move a file, and every shard carries the same corpus hash', () => {
    const reversed = shardFiles([...corpus].reverse(), { index: 2, total: 3 });
    const sorted = shardFiles(corpus, { index: 2, total: 3 });
    expect(reversed).toEqual(sorted);
    expect(sorted.corpusHash).toBe(corpusHash(corpus));
    expect(shardFiles(corpus.slice(1), { index: 2, total: 3 }).corpusHash).not.toBe(
      sorted.corpusHash,
    );
  });

  test('more shards than files leaves some empty, never an error', () => {
    const shards = [1, 2, 3].map((index) => shardFiles(['a.test.ts'], { index, total: 3 }));
    expect(shards.map((shard) => shard.files.length)).toEqual([1, 0, 0]);
  });

  test('with timings: greedy longest-first balances the load, unknown files cost the mean', () => {
    const files = ['a', 'b', 'c', 'd', 'e', 'new'];
    const timings = { a: 100, b: 60, c: 50, d: 30, e: 10 };
    const shards = [1, 2].map((index) => shardFiles(files, { index, total: 2 }, timings));
    expect(shards.flatMap((shard) => shard.files).sort()).toEqual([...files].sort());
    const load = (list: readonly string[]) =>
      list.reduce((sum, file) => sum + ((timings as Record<string, number>)[file] ?? 50), 0);
    const loads = shards.map((shard) => load(shard.files));
    // 100 alone on one side; 60+50+30+10+50(new, the mean) on the other would be 200 — greedy
    // gets within the largest item of perfect.
    expect(Math.abs((loads[0] as number) - (loads[1] as number))).toBeLessThanOrEqual(100);
    expect(shards[0]?.files).toContain('a');
  });
});

// A file's function coverage is the best ONE process reached, so an app's unit step hands the
// processes of its coverage run as groups, and no runner gets half of one.
describe('unit · files that go together are dealt together', () => {
  const groups = Array.from({ length: 9 }, (_, i) => corpus.slice(i * 3, i * 3 + 3)).filter(
    (group) => group.length > 0,
  );
  const files = groups.flat();
  const deal = (total: number, timings?: Record<string, number>) =>
    Array.from({ length: total }, (_, i) =>
      shardFiles(files, { index: i + 1, total }, timings, groups),
    );

  test('every group is on exactly one shard, whole, and the shards are the corpus once', () => {
    for (const total of [1, 2, 4]) {
      const shards = deal(total);
      expect(shards.flatMap((shard) => shard.files).sort()).toEqual([...files].sort());
      for (const group of groups) {
        const holding = shards.filter((shard) => group.some((file) => shard.files.includes(file)));
        expect(holding).toHaveLength(1);
        expect(holding[0]?.files).toEqual(expect.arrayContaining([...group]));
      }
      expect(new Set(shards.map((shard) => shard.corpusHash))).toEqual(
        new Set([corpusHash(files)]),
      );
    }
  });

  test('a group costs the sum of its files, and one the timings do not know their mean', () => {
    const [first = [], second = []] = groups;
    // The second group is three slow files, so it goes first, alone, to shard 1.
    const slow = Object.fromEntries(second.map((file) => [file, 1000]));
    const known = Object.fromEntries(files.map((file) => [file, 10]));
    const [one, two] = deal(2, { ...known, ...slow });
    expect(one?.files).toEqual([...second].sort());
    expect(two?.files).toEqual(expect.arrayContaining([...first]));
  });
});

// CI deals its shards on a COMMITTED weights file (`scripts/lib/ci/test-weights.json`), so the
// weighted deal must be as reproducible as round-robin: every runner and a laptop, one answer.
describe('unit · the weighted split is a pure function of (files, weights, n)', () => {
  const weights: Record<string, number> = Object.fromEntries(
    corpus.map((file, i) => [file, ((i * 37) % 23) * 100 + 5]),
  );

  test('any discovery order, any key order in the weights: the same shards', () => {
    const shuffled = [...corpus].sort((a, b) => (a.slice(-9) < b.slice(-9) ? 1 : -1));
    const reKeyed = Object.fromEntries(Object.entries(weights).reverse());
    for (const index of [1, 2, 3, 4]) {
      expect(shardFiles(shuffled, { index, total: 4 }, reKeyed)).toEqual(
        shardFiles(corpus, { index, total: 4 }, weights),
      );
    }
  });

  test('longest first, each to the lightest shard: the max load is within the largest file of the mean', () => {
    const shards = [1, 2, 3].map((index) => shardFiles(corpus, { index, total: 3 }, weights));
    const loads = shards.map((s) => s.files.reduce((sum, f) => sum + (weights[f] as number), 0));
    const total = loads.reduce((a, b) => a + b, 0);
    const largest = Math.max(...Object.values(weights));
    expect(Math.max(...loads)).toBeLessThanOrEqual(total / 3 + largest);
    // The heaviest file is dealt first, to shard 1 (ties to the lowest index).
    const heaviest = [...corpus].sort((a, b) => (weights[b] as number) - (weights[a] as number))[0];
    expect(shards[0]?.files).toContain(heaviest as string);
  });

  test('weights that know none of the files cost each the same: exactly the round-robin deal', () => {
    // So an app, or a step (`live`) that never wrote timings, handed the same file is unchanged.
    for (const index of [1, 2, 3, 4]) {
      expect(shardFiles(corpus, { index, total: 4 }, { 'other.test.ts': 9 })).toEqual(
        shardFiles(corpus, { index, total: 4 }),
      );
    }
  });

  test('a file the weights do not know costs their mean: not zero, the max, nor the median', () => {
    const files = ['a', 'b', 'c', 'd', 'new'];
    const known = { a: 100, b: 60, c: 50, d: 40 };
    // Mean 62.5, so `new` is dealt second: a | new b, then c and d to the lighter side. Costed 0 the
    // deal reads [a, d] [b, c, new]; costed the max, [a, b] [c, d, new].
    const [one, two] = [1, 2].map((index) => shardFiles(files, { index, total: 2 }, known));
    expect(one?.files).toEqual(['a', 'c']);
    expect(two?.files).toEqual(['b', 'd', 'new']);
  });

  test('where few files are slow, new ones weigh what such a unit really holds', () => {
    // Nine quick files and a slow one: the median says 1, the mean 10.9. Four new files at the median
    // all went where the slow one was not, and at what files cost here they were half a shard late.
    const quick = Array.from({ length: 9 }, (_, at) => `q${at}`);
    const fresh = ['n1', 'n2', 'n3', 'n4'];
    const known = { ...Object.fromEntries(quick.map((file) => [file, 1])), slow: 100 };
    expect(costBy([...quick, 'slow', ...fresh], known)('n1')).toBe(10.9);
  });
});
