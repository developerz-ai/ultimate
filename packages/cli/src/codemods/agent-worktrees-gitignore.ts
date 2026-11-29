// Carries an older app's `.gitignore` to the 31.54.0 scaffold's: the line that keeps an agent's git
// worktree — a whole second checkout under `.claude/worktrees/` — out of a commit and out of the
// `lint` step, whose Biome reads `.gitignore`. Idempotent; an app that ignores `.claude/` whole is
// left alone; no file, no file.

import type { Codemod } from './codemod';

/** The line, as `x new`'s `.gitignore` (`templates/scaffold-repo.ts`) writes it. */
export const AGENT_WORKTREES_IGNORE = '/.claude/worktrees/';

const GITIGNORE = '.gitignore';

/** Lines that already keep the worktrees out: this one, any spelling of it, or all of `.claude/`. */
const COVERING = new Set(
  ['.claude/worktrees', '.claude'].flatMap((dir) => [dir, `${dir}/`, `/${dir}`, `/${dir}/`]),
);

export const codemod: Codemod = {
  id: 'agent-worktrees-gitignore',
  since: '31.54.0',
  summary: `.gitignore gains ${AGENT_WORKTREES_IGNORE}: an agent's worktree is a second checkout, never the app's source`,
  async run(app) {
    const source = await app.read(GITIGNORE);
    if (source === undefined) {
      return {
        changed: [],
        skipped: [
          {
            path: GITIGNORE,
            reason: `the app has no .gitignore, so none was created; add ${AGENT_WORKTREES_IGNORE} to whatever keeps files out of its commits`,
            diff: `+${AGENT_WORKTREES_IGNORE}`,
          },
        ],
      };
    }
    const lines = source.split(/\r?\n/).map((line) => line.trim());
    if (lines.some((line) => COVERING.has(line))) return { changed: [], skipped: [] };
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const base = source === '' || source.endsWith('\n') ? source : `${source}${eol}`;
    await app.write(GITIGNORE, `${base}${AGENT_WORKTREES_IGNORE}${eol}`);
    return { changed: [GITIGNORE], skipped: [] };
  },
};
