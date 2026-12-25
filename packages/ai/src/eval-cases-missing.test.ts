// A case deleted from an eval takes its regression with it: the baseline still held its score and
// nothing compared it, so removing the failing case turned a red gate green with no word said.

import { afterEach, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove; the baseline needs a throwaway directory.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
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
async function evalOf(names: readonly string[], call: 'assert' | 'run' = 'assert') {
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
    scorers: [{ name: 'fixed', score: () => 1 }],
    cases: names.map((name) => ({ name, vars: {} })),
  });
  const outcome = await evaluation[call](gateway).then(
    (result) => (result.passed ? 'passed' : 'failed'),
    (error: unknown) => String(error),
  );
  return { outcome, path };
}

test('a recorded case the run no longer has fails the eval by name', async () => {
  const { outcome } = await evalOf(['easy']);
  expect(outcome).toContain('X_EVAL_THRESHOLD');
  expect(outcome).toContain('regressed: hard not run ← 0.80');
});

test('run() answers it too: its `passed` is false', async () => {
  expect((await evalOf(['easy'], 'run')).outcome).toBe('failed');
  expect((await evalOf(['easy', 'hard'], 'run')).outcome).toBe('passed');
});

test('every recorded case run, and one more, passes', async () => {
  expect((await evalOf(['easy', 'hard', 'new'])).outcome).toBe('passed');
});

test('recording is how a case is dropped: the file is the reviewed diff', async () => {
  Bun.env[RECORD_ENV] = '1';
  const { outcome, path } = await evalOf(['easy']);
  expect(outcome).toBe('passed');
  expect(Object.keys((await readBaseline(path))?.cases ?? {})).toEqual(['easy']);
});
