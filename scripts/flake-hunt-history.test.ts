// `flake-hunt-history.ts` over a `gh` of the test's: only ended hunts of `main` are asked for, one
// whose documents expired is passed over without a finding, each refused call is one, and what could
// not be read is told apart from what was quiet.

import { describe, expect, test } from 'bun:test';
import { FLAKE_LEDGER } from './flake-hunt-file';
import { KEPT_DAYS, pastHunts } from './flake-hunt-history';
import { HUNT_ROUNDS, HUNT_SUITES } from './flake-hunt-round';
import type { RunResult } from './lib/run';

const answer = (output: string, ok = true): RunResult => ({
  command: [],
  code: ok ? 0 : 1,
  ok,
  output,
  durationMs: 1,
  timedOut: false,
});
const doc = (suite: string, seed: number, round: number): string =>
  JSON.stringify({ data: { suite, seed, round, ok: true, complete: true, failures: [] } });
/** The eight artifacts a whole hunt leaves. */
const NAMES = HUNT_SUITES.flatMap((suite) => HUNT_ROUNDS.map((round) => [suite, round] as const));

const NOW = Date.parse('2026-12-30T00:00:00Z');
const RUNS = [
  { databaseId: 3, createdAt: '2026-12-28T09:00:00Z' },
  { databaseId: 2, createdAt: '2026-12-21T09:00:00Z' },
  { databaseId: 1, createdAt: '2026-12-14T09:00:00Z' },
  { databaseId: 9, createdAt: '2026-09-01T09:00:00Z' },
];

const RUN_2_UNREAD: [string, boolean][] = [
  ['2026-12-21T09:00:00Z', true],
  ['2026-12-28T09:00:00Z', false],
];

/**
 * `gh` as GitHub answers it: run 1's documents expired, `refuse` names one call it turns down, and
 * `left` is what run 2 holds for its fourth `live` round instead of the document, or `no round`.
 */
const github = (refuse = 'nothing', left?: 'cut in half' | 'nothing' | 'no round') => {
  const asked: string[] = [];
  const gh = async (args: readonly string[]): Promise<RunResult> => {
    const call = args.join(' ');
    asked.push(call);
    if (call.includes(refuse)) return answer('HTTP 502', false);
    if (args[1] === 'list') return answer(JSON.stringify(RUNS));
    if (args[0] === 'api') {
      const expired = call.includes('/runs/1/');
      if (left === 'no round' && call.includes('/runs/2/')) {
        return answer(JSON.stringify([{ name: 'pages', expired: false }]));
      }
      return answer(JSON.stringify([{ name: 'flake-hunt-unit-1', expired }]));
    }
    const dir = args[args.indexOf('--dir') + 1];
    const run = Number(args[2]);
    for (const [suite, round] of NAMES) {
      const odd = run === 2 && suite === 'live' && round === 4 ? left : undefined;
      const written = odd ?? doc(suite, run * 10 + round, round);
      if (odd !== 'nothing')
        await Bun.write(`${dir}/flake-hunt-${suite}-${round}/${suite}-${round}.json`, written);
    }
    return answer('');
  };
  return { asked, gh };
};

describe('unit · flake-hunt · the hunts GitHub still holds', () => {
  test('the rounds of each, oldest first; an expired or older one is neither a hunt nor a finding', async () => {
    const { asked, gh } = github();
    const { hunts, findings } = await pastHunts('.', FLAKE_LEDGER, gh, NOW);

    expect(hunts.map(({ at, unread, orders }) => [at, unread, [...orders.unit].sort()])).toEqual([
      ['2026-12-21T09:00:00Z', false, [21, 22, 23, 24]],
      ['2026-12-28T09:00:00Z', false, [31, 32, 33, 34]],
    ]);
    expect(findings).toEqual([]);
    expect(asked[0]).toStartWith(
      'run list --workflow flake-hunt.yml --branch main --status completed ',
    );
    expect(asked.some((call) => call.includes('download 1 '))).toBe(false);
    expect(asked.some((call) => call.includes('/runs/9/'))).toBe(false);
  });

  // It may hold the failure nobody could file: a hunt dropped here was a quiet one to the verdict.
  test.each([
    ['run list', 'list the hunts of main', [[new Date(NOW).toISOString(), true]]],
    ['/runs/2/', 'list the rounds of run 2', RUN_2_UNREAD],
    ['download 2 ', 'download the rounds of run 2', RUN_2_UNREAD],
  ])(
    'a refused `%s` is a finding, and its hunt is unread, not absent',
    async (call, what, left) => {
      const { hunts, findings } = await pastHunts('.', FLAKE_LEDGER, github(call).gh, NOW);

      expect(findings.map((one) => [one.code, one.cause])).toEqual([
        ['X_FLAKE_HUNT_FILE_FAILED', `gh could not ${what}: HTTP 502`],
      ]);
      expect(hunts.map(({ at, unread }) => [at, unread])).toEqual([...left] as [string, boolean][]);
    },
  );

  // The round whose upload failed is as likely the red one as any of the seven that arrived.
  test.each([
    ['nobody can parse', 'cut in half'],
    ['whose artifact never arrived', 'nothing'],
    ['missing, as every other one', 'no round'],
  ] as const)(
    'a hunt with a round %s is unread, and no finding: it stays so for 90 days',
    async (_why, left) => {
      const { gh } = github('no call', left);
      const { hunts, findings } = await pastHunts('.', FLAKE_LEDGER, gh, NOW);
      expect(hunts.map(({ at, unread }) => [at, unread])).toEqual(RUN_2_UNREAD);
      expect(findings).toEqual([]);
    },
  );

  test('documents are kept longer than the closing bound takes', () => {
    expect(KEPT_DAYS).toBeGreaterThan(28);
  });
});
