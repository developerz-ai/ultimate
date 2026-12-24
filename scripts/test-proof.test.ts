// This repository is held to what an app only hears as a warning until the next major: every way its
// own suites start sets `ULTIMATE_TEST_PROOF=strict`. One that forgot would be green over files that
// never ran, and would say so in a line nobody waits for.

import { expect, test } from 'bun:test';
import { isJsonObject } from '../packages/core/src/json-object';
import { isStrictProof, TEST_PROOF_ENV } from '../packages/testing/src/test-proof';
import { trackedAppChild } from './lib/app-gate-schedule';
import { repoRoot } from './lib/run';

const read = (path: string): Promise<string> => Bun.file(`${repoRoot()}/${path}`).text();

test('a bun test here is strict, from the preload', () => {
  expect(isStrictProof()).toBe(true);
});

test.each([
  ['the gate', 'scripts/verify.ts', "Bun.env[TEST_PROOF_ENV] ??= 'strict';"],
  ['the preload', 'scripts/test-setup.ts', "Bun.env[TEST_PROOF_ENV] ??= 'strict';"],
])('%s: %s asks for it', async (_who, path, line) => {
  expect(await read(path)).toContain(line);
});

test('the tracked apps are gated strict, over whatever the caller gave them', async () => {
  let given: Readonly<Record<string, string | undefined>> | undefined;
  const run = trackedAppChild(async (command, options) => {
    given = options.env;
    return { command, code: 0, ok: true, stdout: '', stderr: '', durationMs: 1 };
  });
  await run(['x', 'verify'], { cwd: '.', env: { [TEST_PROOF_ENV]: 'warn', KEPT: 'yes' } });
  expect(given).toMatchObject({ [TEST_PROOF_ENV]: 'strict', KEPT: 'yes' });
});

test('bun run test and test:affected judge an early exit in the x process, so they ask too', async () => {
  const manifest: unknown = JSON.parse(await read('package.json'));
  const scripts =
    isJsonObject(manifest) && isJsonObject(manifest['scripts']) ? manifest['scripts'] : {};
  for (const name of ['test', 'test:affected']) {
    expect([name, scripts[name]]).toEqual([
      name,
      expect.stringMatching(new RegExp(`^${TEST_PROOF_ENV}=strict bun run `)),
    ]);
  }
});
