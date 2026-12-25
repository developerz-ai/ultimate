// Which listed codemods changed after the release that carries them: a hop runs only what comes after
// the version it leaves (`since` in (from, to]), so a repair made under a `since` the last tag already
// holds reaches no app past it (2026-12-24: five of them). Read by `template-codemods.ts`.
//
// SEEN: the codemod's own module, `packages/cli/src/codemods/<id>.ts` (`codemods/index.test.ts` holds
// the name). NOT SEEN: a helper it imports: one edit to `engine-edits.ts` would accuse thirty.

import { compareVersions } from '../packages/cli/src/upgrade-plan';
import type { GitRunner } from './lib/git-fetch';

export const CODEMOD_DIR = 'packages/cli/src/codemods';

/** What a module does, without its comments, types and layout: a reworded header repairs nothing. */
const codeOf = (text: string): string =>
  new Bun.Transpiler({ loader: 'ts', minifyWhitespace: true }).transformSync(text);

/** The changed modules of codemods the release `latest` already carried, whose code is not the tag's. */
export async function repairedInPlace(input: {
  readonly root: string;
  readonly latest: string;
  /** Repo-relative paths that differ from the tag, untracked ones included. */
  readonly changed: readonly string[];
  readonly codemods: readonly { readonly id: string; readonly since: string }[];
  readonly runner: GitRunner;
}): Promise<readonly string[]> {
  const { root, latest, runner } = input;
  const changed = new Set(input.changed);
  const repaired: string[] = [];
  for (const { id, since } of input.codemods) {
    const path = `${CODEMOD_DIR}/${id}.ts`;
    if (!changed.has(path) || compareVersions(since, latest) > 0) continue;
    const shown = await runner(['git', 'show', `v${latest}:${path}`], { cwd: root });
    // Absent from the tag: a new codemod under an old `since`, which no app past it would run either.
    const same =
      shown.ok && codeOf(shown.output) === codeOf(await Bun.file(`${root}/${path}`).text());
    if (!same) repaired.push(path);
  }
  return repaired;
}
