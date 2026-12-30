// `flake-hunt-history.ts` over a `gh` of the test's: only ended hunts of `main` are asked for, one
// whose documents expired is passed over without a finding, and each refused call is one.

import { describe, expect, test } from 'bun:test';
import { FLAKE_LEDGER } from './flake-hunt-file';
import { KEPT_DAYS, pastHunts } from './flake-hunt-history';
import type { RunResult } from './lib/run';

const answer = (output: string, ok = true): RunResult => ({
  command: [],
  code: ok ? 0 : 1,
  ok,
  output,
  durationMs: 1,
  timedOut: false,
});
const doc = (suite: string, seed: number): string =>
  JSON.stringify({ data: { suite, seed, round: 1, ok: true, complete: true, failures: [] } });

const NOW = Date.parse('2026-12-30T00:00:00Z');
const RUNS = [
  { databaseId: 3, createdAt: '2026-12-28T09:00:00Z' },
  { databaseId: 2, createdAt: '2026-12-21T09:00:00Z' },
  { databaseId: 1, createdAt: '2026-12-14T09:00:00Z' },
  { databaseId: 9, createdAt: '2026-09-01T09:00:00Z' },
];

/** `gh` as GitHub answers it: run 1's documents expired, `refuse` names one call it turns down. */
const github = (refuse = 'nothing') => {
  const asked: string[] = [];
  const gh = async (args: readonly string[]): Promise<RunResult> => {
    const call = args.join(' ');
    asked.push(call);
    if (call.includes(refuse)) return answer('HTTP 502', false);
    if (args[1] === 'list') return answer(JSON.stringify(RUNS));
    if (args[0] === 'api') {
      const expired = call.includes('/runs/1/');
      return answer(JSON.stringify([{ name: 'flake-hunt-unit-1', expired }]));
    }
    const dir = args[args.indexOf('--dir') + 1];
    await Bun.write(`${dir}/flake-hunt-unit-1/unit-1.json`, doc('unit', Number(args[2])));
    await Bun.write(`${dir}/flake-hunt-live-1/live-1.json`, 'cut in half');
    return answer('');
  };
  return { asked, gh };
};

describe('unit · flake-hunt · the hunts GitHub still holds', () => {
  test('the rounds of each, oldest first; an expired or older one is neither a hunt nor a finding', async () => {
    const { asked, gh } = github();
    const { hunts, findings } = await pastHunts('.', FLAKE_LEDGER, gh, NOW);

    expect(hunts.map(({ at, rounds }) => [at, rounds.map((one) => one.seed)])).toEqual([
      ['2026-12-21T09:00:00Z', [2]],
      ['2026-12-28T09:00:00Z', [3]],
    ]);
    expect(findings).toEqual([]);
    expect(asked[0]).toStartWith(
      'run list --workflow flake-hunt.yml --branch main --status completed ',
    );
    expect(asked.some((call) => call.includes('download 1 '))).toBe(false);
    expect(asked.some((call) => call.includes('/runs/9/'))).toBe(false);
  });

  test.each([
    ['run list', 'list the hunts of main', 0],
    ['/runs/2/', 'list the rounds of run 2', 1],
    ['download 2 ', 'download the rounds of run 2', 1],
  ])(
    'a refused `%s` is a finding, and the other hunts are still read',
    async (call, what, left) => {
      const { hunts, findings } = await pastHunts('.', FLAKE_LEDGER, github(call).gh, NOW);

      expect(findings.map((one) => [one.code, one.cause])).toEqual([
        ['X_FLAKE_HUNT_FILE_FAILED', `gh could not ${what}: HTTP 502`],
      ]);
      expect(hunts).toHaveLength(left);
    },
  );

  test('documents are kept longer than the closing bound takes', () => {
    expect(KEPT_DAYS).toBeGreaterThan(28);
  });
});
