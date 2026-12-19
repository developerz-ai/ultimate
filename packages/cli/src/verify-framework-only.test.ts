// `roadmap` checks a file only the framework repository ships, so in an app it is not a step that
// skipped — it does not apply, and strict never asks an app to write a why for it. A why an app
// already carries is a warning to drop, never red.

import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp or recursive remove.
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir().
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { APP_CONFIG_FILE } from '@ultimat3/core';
import { msg } from './messages';
import { VERIFY_FLOOR_FILE } from './verify-floor';
import { FRAMEWORK_ONLY_STEPS } from './verify-framework-only';
import { runVerify } from './verify-run';
import type { VerifyContext, VerifyStep } from './verify-step';
import { STRICT_UNRUN_CODE } from './verify-strict';

const runner: VerifyContext['runner'] = async (command) => ({
  command,
  code: 0,
  ok: true,
  stdout: '',
  stderr: '',
  durationMs: 0,
});

const STEPS: readonly VerifyStep[] = [
  { name: 'lint', summary: 'lint', run: async () => ({ ok: true, findings: [] }) },
  {
    name: 'roadmap',
    summary: 'roadmap',
    applies: async () => false,
    run: async () => ({ ok: true, findings: [] }),
  },
];

const run = async (input: { app: boolean; floor?: object }) => {
  const root = await mkdtemp(join(tmpdir(), 'x-verify-framework-only-'));
  try {
    if (input.app)
      await Bun.write(
        join(root, APP_CONFIG_FILE),
        "export const config = { name: 'fixture-app' };\n",
      );
    if (input.floor !== undefined) {
      await Bun.write(join(root, VERIFY_FLOOR_FILE), JSON.stringify(input.floor));
    }
    const result = await runVerify(STEPS, { root, runner });
    const roadmap = result.steps?.find((step) => step.name === 'roadmap');
    return { result, roadmap, data: result.data as { unwaived?: readonly string[] } };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe('unit · a framework-only step in an app', () => {
  test('roadmap is the framework-only list', () => {
    expect(FRAMEWORK_ONLY_STEPS).toEqual(['roadmap']);
  });

  test('strict app with no why: green, the step not applicable, nothing to write', async () => {
    const { result, roadmap } = await run({ app: true, floor: { steps: [] } });
    expect(result.ok).toBe(true);
    expect(roadmap?.findings).toEqual([]);
    expect(roadmap?.skipped).toBe(true);
    expect(roadmap?.warnings).toBeUndefined();
  });

  test("an app's written why for it is a warning to drop it, never red", async () => {
    const floor = { steps: [], skip: { roadmap: 'a framework-repository step' } };
    const { result, roadmap } = await run({ app: true, floor });
    expect(result.ok).toBe(true);
    expect(roadmap?.warnings).toEqual([msg('cli.verify.waiverNotApplicable', { step: 'roadmap' })]);
    // A key the catalog holds, never the loud ⟦miss⟧.
    expect(roadmap?.warnings?.[0]).toStartWith('x.verify.json "skip" excuses roadmap');
    // The catalog holds the sentence: a missing key renders as ⟦key⟧, never as English.
    expect(roadmap?.warnings?.[0]).toContain('drop its entry');
  });

  test('"strict": false does not list it among the unwaived', async () => {
    const { data } = await run({ app: true, floor: { steps: [], strict: false } });
    expect(data.unwaived ?? []).not.toContain('roadmap');
  });

  test('the framework repository (no app config) still owes the step a check or a why', async () => {
    const { result, roadmap } = await run({ app: false, floor: { steps: [] } });
    expect(result.ok).toBe(false);
    expect(roadmap?.findings.map((finding) => finding.code)).toEqual([STRICT_UNRUN_CODE]);
  });
});
