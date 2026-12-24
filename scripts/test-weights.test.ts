// `scripts/test-weights.ts`, run: a downloaded CI run becomes the canonical weights file plus the
// loads it predicts, and a directory holding no measured part is refused, never an empty file.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API; mkdtemp/rm own the fixture directory.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { parseWeights, renderWeights } from './lib/ci/test-weights';

const SCRIPT = join(import.meta.dir, 'test-weights.ts');

/** Three test files of this tree, in path order. */
const A = 'scripts/dist-tag.test.ts';
const B = 'scripts/release.test.ts';
const C = 'scripts/test-weights.test.ts';

const run = async (args: readonly string[]) => {
  const child = Bun.spawn(['bun', SCRIPT, ...args, '--json'], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 60_000,
  });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, doc: JSON.parse(stdout) as Record<string, unknown> };
};

const withDir = async (body: (dir: string) => Promise<void>) => {
  const dir = await mkdtemp(join(tmpdir(), 'test-weights-run-'));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe('unit · scripts/test-weights.ts', () => {
  test('two runs` artifacts: each file its median, a file the tree lost dropped, loads predicted', () =>
    withDir(async (dir) => {
      const part = async (
        [ci, name]: readonly [run: string, part: string],
        files: readonly string[],
        ms: Record<string, number>,
      ) => {
        const at = join(dir, ci);
        await Bun.write(
          join(at, `verify-part-${name}-attempt-1`, `${name}.attempt-1.json`),
          JSON.stringify({ steps: [{ name: 'unit', shard: { files } }] }),
        );
        await Bun.write(
          join(at, `test-timings-${name}-attempt-1`, 'test-timings.json'),
          JSON.stringify({ version: 1, files: ms }),
        );
      };
      // Files this tree holds: the script drops any it does not, as `gone` is.
      const gone = 'scripts/no-such-file.test.ts';
      await part(['100', 'unit-1'], [A, gone], { [A]: 2000, [gone]: 9000 });
      await part(['200', 'unit-1'], [A], { [A]: 6000, [B]: 1 });
      await part(['200', 'unit-2'], [B, C], { [B]: 8000, [C]: 4000 });
      const out = join(dir, 'weights.json');
      const { code, doc } = await run([join(dir, '100'), join(dir, '200'), '--out', out]);
      expect(code).toBe(0);
      const raw = await Bun.file(out).text();
      const weights = parseWeights(JSON.parse(raw));
      if (typeof weights === 'string') return expect.unreachable(weights);
      expect(weights.files).toEqual({ [A]: 4000, [B]: 8000, [C]: 4000 });
      expect(weights.source).toBe('the median of ci runs 100, 200');
      expect(raw).toBe(renderWeights(weights));
      // Two shards: round-robin deals A+C | B = 2 s | 2 s at four workers; weighted, the same.
      expect((doc['data'] as { predicted: unknown }).predicted).toEqual([
        { shards: 2, roundRobinSeconds: [2, 2], weightedSeconds: [2, 2] },
        { shards: 3, roundRobinSeconds: [1, 2, 1], weightedSeconds: [2, 1, 1] },
      ]);
    }));

  test('a run whose every measured file has left the tree is not called unpaired', () =>
    withDir(async (dir) => {
      const gone = 'scripts/no-such-file.test.ts';
      await Bun.write(
        join(dir, 'verify-part-unit-1-attempt-1', 'unit-1.attempt-1.json'),
        JSON.stringify({ steps: [{ name: 'unit', shard: { files: [gone] } }] }),
      );
      await Bun.write(
        join(dir, 'test-timings-unit-1-attempt-1', 'test-timings.json'),
        JSON.stringify({ version: 1, files: { [gone]: 9000 } }),
      );
      const out = join(dir, 'weights.json');
      const { code, doc } = await run([dir, '--out', out]);
      expect(code).toBe(1);
      const [finding] = doc['findings'] as { code: string; cause: string }[];
      expect(finding?.code).toBe('X_CORPUS_UNSCANNED');
      expect(finding?.cause).toContain('1 file(s) measured, and this tree holds none of them');
      expect(finding?.cause).not.toContain('paired');
      expect(await Bun.file(out).exists()).toBe(false);
    }));

  test('a directory with no paired part is X_CORPUS_UNSCANNED, and nothing is written', () =>
    withDir(async (dir) => {
      await mkdir(join(dir, 'test-timings-unit-1-attempt-1'), { recursive: true });
      await Bun.write(join(dir, 'test-timings-unit-1-attempt-1', 'test-timings.json'), '{}');
      const out = join(dir, 'weights.json');
      const { code, doc } = await run([dir, '--out', out]);
      expect(code).toBe(1);
      const [finding] = doc['findings'] as { code: string; cause: string }[];
      expect(finding?.code).toBe('X_CORPUS_UNSCANNED');
      expect(finding?.cause).toContain('test-timings-unit-1-attempt-1');
      expect(await Bun.file(out).exists()).toBe(false);
    }));
});
