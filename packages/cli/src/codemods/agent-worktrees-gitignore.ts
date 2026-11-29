// Carries an older app's `.gitignore` to the 31.54.0 scaffold's: the line that keeps an agent's git
// worktree (`.claude/worktrees/`) out of a commit and out of Biome's `lint`. Idempotent; coverage is
// Git's effective rule — last matching line wins, `.claude/` whole counts — so a later `!` negation
// is reported, never overridden; no file, no file.

import type { Codemod } from './codemod';

/** The line, as `x new`'s `.gitignore` (`templates/scaffold-repo.ts`) writes it. */
export const AGENT_WORKTREES_IGNORE = '/.claude/worktrees/';

const GITIGNORE = '.gitignore';

/** The spellings of a directory's ignore line: anchored or not, trailing slash or not. */
const spellings = (dir: string): ReadonlySet<string> =>
  new Set([dir, `${dir}/`, `/${dir}`, `/${dir}/`]);

/**
 * The two directories whose ignore keeps the worktrees out: the worktrees themselves, or `.claude`
 * whole — Git never re-includes a path whose parent directory is excluded.
 */
const DIRS = [spellings('.claude/worktrees'), spellings('.claude')] as const;

/**
 * Git's verdict for one directory: the last line naming it, negated or not, wins. `undefined` when
 * no line names it; otherwise the deciding line, and whether it ignores.
 */
const lastRule = (
  lines: readonly string[],
  names: ReadonlySet<string>,
): { readonly line: string; readonly ignores: boolean } | undefined => {
  for (const line of [...lines].reverse()) {
    if (names.has(line)) return { line, ignores: true };
    if (line.startsWith('!') && names.has(line.slice(1))) return { line, ignores: false };
  }
  return undefined;
};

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
    const rules = DIRS.map((names) => lastRule(lines, names));
    if (rules.some((rule) => rule?.ignores === true)) return { changed: [], skipped: [] };
    const negations = rules.flatMap((rule) => (rule === undefined ? [] : [rule.line]));
    if (negations.length > 0) {
      return {
        changed: [],
        skipped: [
          {
            path: GITIGNORE,
            reason: `${negations.join(' and ')} decides last (Git's last matching line wins), so the agent worktrees stay visible to commits and lint; delete it to keep them out, or keep it on purpose — this run leaves .gitignore as it is`,
            diff: negations.map((line) => `-${line}`).join('\n'),
          },
        ],
      };
    }
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const base = source === '' || source.endsWith('\n') ? source : `${source}${eol}`;
    await app.write(GITIGNORE, `${base}${AGENT_WORKTREES_IGNORE}${eol}`);
    return { changed: [GITIGNORE], skipped: [] };
  },
};
