// Carries an older app's `.gitignore` to the 31.54.0 scaffold's: the line that keeps an agent's git
// worktree (`.claude/worktrees/`) out of a commit and out of Biome's `lint`. Idempotent; `.claude/`
// ignored whole counts, and a later `!` negation is reported (`gitignore-line.ts`).

import type { Codemod } from './codemod';
import { gitignoreLine } from './gitignore-line';

/** The line, as `x new`'s `.gitignore` (`templates/scaffold-repo.ts`) writes it. */
export const AGENT_WORKTREES_IGNORE = '/.claude/worktrees/';

/** The spellings of a directory's ignore line: anchored or not, trailing slash or not. */
const spellings = (dir: string): ReadonlySet<string> =>
  new Set([dir, `${dir}/`, `/${dir}`, `/${dir}/`]);

export const codemod: Codemod = {
  id: 'agent-worktrees-gitignore',
  since: '31.54.0',
  summary: `.gitignore gains ${AGENT_WORKTREES_IGNORE}: an agent's worktree is a second checkout, never the app's source`,
  run: gitignoreLine({
    line: AGENT_WORKTREES_IGNORE,
    paths: [spellings('.claude/worktrees'), spellings('.claude')],
    stays: 'the agent worktrees stay visible to commits and lint',
  }),
};
