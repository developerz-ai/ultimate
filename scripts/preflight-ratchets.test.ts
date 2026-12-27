// The batch must answer exactly what each ratchet answers alone: `preflight` believes it instead of
// starting twelve processes that each read and mask the whole tree again.

import { expect, setDefaultTimeout, test } from 'bun:test';
import { REPO_SCAN_TIMEOUT_MS, repoRoot, run } from './lib/run';
import { preflightSteps } from './preflight-plan';
import { answerRatchets, RATCHET_CHECKS } from './preflight-ratchets';

// Runs real guards over the whole tree, so the file runs on the repo-scan backstop.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const documents = async (names: readonly string[]): Promise<readonly string[]> => {
  const ran = await run(['bun', 'run', 'scripts/preflight-ratchets.ts', ...names], {
    cwd: repoRoot(),
    timeoutMs: REPO_SCAN_TIMEOUT_MS,
  });
  return ran.output.split('\n').filter((line) => line.startsWith('{"ok":'));
};

test('unit · every cheap step of the plan is one the batch can answer for', () => {
  const cheap = preflightSteps({ touched: [], moved: [] }).filter((step) => !step.heavy);
  expect(Object.keys(RATCHET_CHECKS)).toEqual(cheap.map((step) => step.name));
});

test('live process · a ratchet answers the same in the batch as alone', async () => {
  // The two that cost under a second; one is a ratchet over git, one reads a committed table.
  const names = ['test-slow', 'vanished-tests'];
  const batch = await documents(names);
  expect(batch.map((line) => (JSON.parse(line) as { script: string }).script)).toEqual(names);
  for (const [at, name] of names.entries()) {
    const alone = await run(['bun', 'run', `scripts/${name}.ts`, '--json'], { cwd: repoRoot() });
    const line = alone.output.split('\n').find((one) => one.startsWith('{"ok":'));
    // The whole document, not its verdict alone: the batch adds how long it took and nothing else.
    const { data, ...rest } = JSON.parse(batch[at] ?? '{}') as { data: Record<string, unknown> };
    const { ms, ...own } = data;
    expect(typeof ms, name).toBe('number');
    expect({ ...rest, data: own }, name).toEqual(JSON.parse(line ?? '{}'));
  }
});

test('unit · one that is red or does not load costs the batch its green, and no other its verdict', async () => {
  const told: string[] = [];
  const answers = (ok: boolean) => async () => ({
    check: async () => ({ ok, script: 'any', summary: '' }),
  });
  const batch = (checks: Parameters<typeof answerRatchets>[1]) =>
    answerRatchets('/', checks, (text) => {
      told.push((JSON.parse(text) as { script: string }).script);
    });
  const crash = async () => expect.unreachable('a module mid-edit');
  expect(await batch({ first: answers(true), last: answers(true) })).toBe(true);
  expect(await batch({ red: answers(false), after: answers(true) })).toBe(false);
  expect(await batch({ crash, alive: answers(true) })).toBe(false);
  expect(told).toEqual(['first', 'last', 'red', 'after', 'alive']);
});

test('live process · the batch exits 1 for a red check, after every verdict is out', async () => {
  const ran = await run(['bun', 'run', 'scripts/preflight-ratchets.ts', 'vanished-tests'], {
    cwd: repoRoot(),
    // No repository, so nothing can be compared: the one red of these that needs no edit.
    env: { ...Bun.env, GIT_DIR: '/nonexistent/.git' },
  });
  expect(ran.output).toContain('X_PREFLIGHT_BASE_MISSING');
  expect(ran.code).toBe(1);
});

test('live process · a name that is no cheap ratchet is refused', async () => {
  const ran = await run(['bun', 'run', 'scripts/preflight-ratchets.ts', 'nope', '--json'], {
    cwd: repoRoot(),
  });
  expect(ran.code).toBe(1);
  expect(ran.output).toContain('X_CLI_BAD_FLAG');
});
