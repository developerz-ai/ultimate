// The boundaries step says how many guard findings `guards/shipped.json`'s allow rows excused: an
// exception is a decision someone reviews, and a count that moves is how a reviewer sees it moved.

import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp or recursive remove.
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir().
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { SHIPPED_GUARD_CONFIG } from './guards-built-in';
import { renderJson } from './output';
import { VERIFY_STEPS } from './verify-checks';
import { runVerify } from './verify-run';
import type { VerifyContext, VerifyStep } from './verify-step';

const runner: VerifyContext['runner'] = async (command) => ({
  command,
  code: 0,
  ok: true,
  stdout: '',
  stderr: '',
  durationMs: 0,
});

const boundaries = (): VerifyStep => {
  const step = VERIFY_STEPS.find((one) => one.name === 'boundaries');
  return step ?? expect.unreachable('the gate has no boundaries step');
};

/** Two raw fetches; the allow row excuses the vendor's, the other still gates. */
const withApp = async (allow: unknown, body: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'x-boundaries-allowed-'));
  try {
    await Bun.write(join(root, 'package.json'), JSON.stringify({ engines: { bun: '1.4.4' } }));
    await Bun.write(
      join(root, SHIPPED_GUARD_CONFIG),
      JSON.stringify({ severity: {}, allow: { 'raw-fetch': allow } }),
    );
    await Bun.write(
      join(root, 'apps/web/api/vendor.ts'),
      "export const ping = () => fetch('https://a.test');\n",
    );
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe('unit · the boundaries step carries allowed', () => {
  test('one excused finding is allowed: 1 on the outcome and on the run step', async () => {
    await withApp([{ glob: 'apps/web/api/vendor.ts', why: 'the SDK owns it' }], async (root) => {
      const outcome = await boundaries().run({ root, runner });
      expect(outcome.allowed).toBe(1);
      const result = await runVerify([boundaries()], { root, runner, only: 'boundaries' });
      // `StepResult` names no `allowed` until output.ts carries it into `--json`.
      const step: unknown = result.steps?.[0];
      expect(step).toMatchObject({ name: 'boundaries', allowed: 1 });
    });
  });

  test('no row matching anything is allowed: 0, said rather than left out', async () => {
    await withApp([], async (root) => {
      expect((await boundaries().run({ root, runner })).allowed).toBe(0);
    });
  });
});

describe('unit · x verify --json carries allowed on the boundaries step', () => {
  test('the run step and its --json line both say allowed: 1', async () => {
    await withApp([{ glob: 'apps/web/api/vendor.ts', why: 'the SDK owns it' }], async (root) => {
      const result = await runVerify([boundaries()], { root, runner });
      expect(result.steps?.[0]?.allowed).toBe(1);
      const json = JSON.parse(renderJson(result)) as { steps: { allowed?: number }[] };
      expect(json.steps[0]?.allowed).toBe(1);
    });
  });
});
