// A codemod that adds one line to an app's `.gitignore`, by Git's effective rule: the last matching
// line wins, and nothing re-includes a path whose directory is ignored whole. A `!` that decides is
// listed, never overridden; no file is listed, never created.

import type { CodemodApp, CodemodResult } from './codemod';

const GITIGNORE = '.gitignore';

export interface GitignoreLine {
  /** The line, as `x new`'s `.gitignore` (`templates/scaffold-repo.ts`) writes it. */
  readonly line: string;
  /** Every spelling of each path whose ignore keeps the files out: itself, or a directory over it. */
  readonly paths: readonly ReadonlySet<string>[];
  /** What stays visible while a `!` line decides, to whom: `the agent worktrees … commits and lint`. */
  readonly stays: string;
}

/** Git's verdict for one path: the last line naming it, negated or not; undefined when none does. */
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

export const gitignoreLine =
  ({ line, paths, stays }: GitignoreLine) =>
  async (app: CodemodApp): Promise<CodemodResult> => {
    const skip = (reason: string, diff: string): CodemodResult => ({
      changed: [],
      skipped: [{ path: GITIGNORE, reason, diff }],
    });
    const source = await app.read(GITIGNORE);
    if (source === undefined) {
      return skip(
        `the app has no .gitignore, so none was created; add ${line} to whatever keeps files out of its commits`,
        `+${line}`,
      );
    }
    const lines = source.split(/\r?\n/).map((one) => one.trim());
    const rules = paths.map((names) => lastRule(lines, names));
    if (rules.some((rule) => rule?.ignores === true)) return { changed: [], skipped: [] };
    const negations = rules.flatMap((rule) => (rule === undefined ? [] : [rule.line]));
    if (negations.length > 0) {
      return skip(
        `${negations.join(' and ')} decides last (Git's last matching line wins), so ${stays}; delete it to keep them out, or keep it on purpose — this run leaves .gitignore as it is`,
        negations.map((one) => `-${one}`).join('\n'),
      );
    }
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const base = source === '' || source.endsWith('\n') ? source : `${source}${eol}`;
    await app.write(GITIGNORE, `${base}${line}${eol}`);
    return { changed: [GITIGNORE], skipped: [] };
  };
