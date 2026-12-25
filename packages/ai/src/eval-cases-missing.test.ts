// A case deleted from an eval takes its regression with it: the baseline still held its score and
// nothing compared it, so removing the failing case turned a red gate green with no word said.

import { afterEach, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove; the baseline needs a throwaway directory.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { installLogSink } from '@ultimat3/core';
import { RECORD_ENV, readBaseline, writeBaseline } from './eval-baseline';
import { defineEval, resetEvals } from './evals';
import type { Gateway } from './gateway';
import { useFixtureModels } from './model-fixture';
import { definePrompt, resetPrompts } from './prompt';

useFixtureModels();

const dirs: string[] = [];
afterEach(async () => {
  delete Bun.env[RECORD_ENV];
  resetEvals();
  resetPrompts();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const gateway = { generate: async () => ({ text: 'answer' }) } as unknown as Gateway;

/** An eval over `names`, every case scoring 1, against a baseline that recorded easy and hard. */
async function evalOf(names: readonly string[], score = 1, call: 'assert' | 'run' = 'assert') {
  const dir = await mkdtemp(join(tmpdir(), 'x-eval-missing-'));
  dirs.push(dir);
  const path = join(dir, 'refunds.baseline.json');
  const prompt = definePrompt({ id: 'refunds', version: '1.0.0', template: 'Refund?' });
  await writeBaseline(path, {
    eval: 'refunds',
    prompt: prompt.ref,
    promptHash: prompt.hash,
    score: 0.9,
    cases: { easy: 1, hard: 0.8 },
  });
  const evaluation = defineEval({
    name: 'refunds',
    prompt,
    baseline: path,
    tolerance: 0,
    scorers: [{ name: 'fixed', score: () => score }],
    cases: names.map((name) => ({ name, vars: {} })),
  });
  const lines: Record<string, unknown>[] = [];
  const release = installLogSink((line) => lines.push(JSON.parse(line)));
  const outcome = await evaluation[call](gateway).then(
    (result) => (result.passed ? 'passed' : 'failed'),
    (error: unknown) => String(error),
  );
  release();
  return { outcome, path, warnings: lines.filter((line) => line['msg'] === 'eval.cases_missing') };
}

test('a recorded case the run no longer has is named, with the score that went with it', async () => {
  const { outcome, warnings } = await evalOf(['easy']);
  expect(outcome).toBe('passed');
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({
    level: 'warn',
    cause:
      'eval "refunds" passed without 1 case(s) its baseline records: hard (0.80); a case that is not run cannot regress',
  });
  expect(String(warnings[0]?.['fix'])).toContain('ULTIMATE_EVAL_RECORD=1 x test eval');
});

test('run() says it too, once: from the next major its `passed` is false', async () => {
  const { outcome, warnings } = await evalOf(['easy'], 1, 'run');
  expect(outcome).toBe('passed');
  expect(warnings.map((line) => line['cause'])).toEqual([
    'eval "refunds" passed without 1 case(s) its baseline records: hard (0.80); a case that is not run cannot regress',
  ]);
  expect((await evalOf(['easy'], 0, 'run')).warnings).toEqual([]);
  expect((await evalOf(['easy', 'hard'], 1, 'run')).warnings).toEqual([]);
  Bun.env[RECORD_ENV] = '1';
  expect((await evalOf(['easy'], 1, 'run')).warnings).toEqual([]);
});

test('every recorded case run, and one more, is no news', async () => {
  const { outcome, warnings } = await evalOf(['easy', 'hard', 'new']);
  expect([outcome, warnings]).toEqual(['passed', []]);
});

test('a run that failed says its own failure only', async () => {
  const { outcome, warnings } = await evalOf(['easy'], 0);
  expect(outcome).toContain('X_EVAL_THRESHOLD');
  expect(warnings).toEqual([]);
});

test('recording is how a case is dropped: the file is the reviewed diff', async () => {
  Bun.env[RECORD_ENV] = '1';
  const { outcome, path, warnings } = await evalOf(['easy']);
  expect([outcome, warnings]).toEqual(['passed', []]);
  expect(Object.keys((await readBaseline(path))?.cases ?? {})).toEqual(['easy']);
});
