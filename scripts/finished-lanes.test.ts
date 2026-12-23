// `finished-lanes.ts`: the lanes row over an injected `gh` — `next` present, missing, only a branch
// sharing its prefix, and an unreadable answer. The previous major is never asked about.

import { describe, expect, test } from 'bun:test';
import { lanesRow } from './finished-lanes';
import type { Runner } from './finished-rule';
import type { RunResult } from './lib/run';

const answer = (output: string, ok = true): RunResult => ({
  command: [],
  code: ok ? 0 : 1,
  ok,
  output,
  durationMs: 0,
  timedOut: false,
});
const refs =
  (present: readonly string[], asked: string[] = []): Runner =>
  async (args) => {
    asked.push(args[1] ?? '');
    const prefix = (args[1] ?? '').replace('repos/{owner}/{repo}/git/matching-refs/', 'refs/');
    return answer(present.filter((ref) => ref.startsWith(prefix)).join('\n'));
  };

describe('finished · lanes-exist', () => {
  test('next alone is green, and nothing else is asked for', async () => {
    const asked: string[] = [];
    const row = await lanesRow('/', refs(['refs/heads/next'], asked));
    expect(row.verdict).toBe('green');
    expect(asked).toEqual(['repos/{owner}/{repo}/git/matching-refs/heads/next']);
  });

  test('no next is red, and the fix creates it', async () => {
    const row = await lanesRow('/', refs([]));
    expect(row.verdict).toBe('red');
    expect(row.findings.map((one) => one.code)).toEqual(['X_FINISHED_LANE_ABSENT']);
    expect(row.findings[0]?.fix).toStartWith('git push origin origin/main:refs/heads/next ');
  });

  test('a branch that only shares the prefix is not next', async () => {
    expect((await lanesRow('/', refs(['refs/heads/next-sync-tmp']))).verdict).toBe('red');
  });

  test('a gh that answers nothing is unverdicted, never green', async () => {
    const gh: Runner = async () => answer('gh: not logged in', false);
    expect((await lanesRow('/', gh)).verdict).toBe('unverdicted');
  });
});
