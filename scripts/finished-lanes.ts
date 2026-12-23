// The finished row "lanes exist": origin has `next`, where a breaking change waits for the major
// window. No older major has a lane: fixes ship on the latest major only (SECURITY.md). Read
// through an injected `gh` runner.

import type { FinishedRow, Runner } from './finished-rule';
import { green, red, unverdicted } from './finished-rule';

const NEXT_REF = ['api', 'repos/{owner}/{repo}/git/matching-refs/heads/next', '--jq', '.[].ref'];

export async function lanesRow(root: string, gh: Runner): Promise<FinishedRow> {
  const next = await gh(NEXT_REF, root);
  if (!next.ok) {
    return unverdicted('lanes-exist', `gh ${NEXT_REF.join(' ')}`, 'gh answered no branch list');
  }
  // `matching-refs` matches by prefix, so `next-…` answers too.
  if (next.output.split('\n').some((line) => line.trim() === 'refs/heads/next')) {
    return green('lanes-exist', 'next exists');
  }
  return red('lanes-exist', 'next is absent', [
    {
      code: 'X_FINISHED_LANE_ABSENT',
      cause:
        'origin has no next branch, so a breaking change has no lane to wait on (X_BREAKING_ON_MAIN)',
      fix: 'git push origin origin/main:refs/heads/next   # then: gh workflow run next-sync.yml',
      at: 'wiki/Stability.md',
    },
  ]);
}
