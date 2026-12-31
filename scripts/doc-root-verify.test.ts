// The framework's gate is `bun run verify`. `bun run x -- verify` needs an app: at this repository's
// root it answers X_NOT_IN_APP, so `main-red.md`'s `git bisect run bun run x -- verify` called every
// commit red. A page may give it `--cwd <app>`, which is the app's gate.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { readMarkdown } from './lib/doc-citations';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

/** The pages of this repository's own upkeep, run from its root. The wiki's are an app's reader's. */
const PAGES = ['*.md', 'docs/ops/**/*.md', 'docs/architecture/**/*.md', '.dz/**/*.md'];
/** `plan` and `merge` read no app (`packages/cli/src/cmd-verify-spec.ts`). */
const AT_ROOT = /bun run x -- verify\b(?! (?:plan|merge)\b)(?![^`\n;&|]*--cwd)/;

const misled = (page: string): readonly string[] =>
  page.split('\n').filter((line) => AT_ROOT.test(line) && !line.includes('X_NOT_IN_APP'));

describe('unit · docs · the gate at the root is named by the command that runs it', () => {
  test('no page of the upkeep hands its reader the one that is refused', async () => {
    const pages = (
      await Promise.all(PAGES.map((glob) => readMarkdown(repoRoot(), glob, () => false)))
    ).flat();

    expect(pages.length).toBeGreaterThan(20);
    expect(
      pages.flatMap(({ path, text }) => misled(text).map((line) => `${path}: ${line}`)),
    ).toEqual([]);
  });

  test('what it reads for: the bare form, never an app’s, a merge or the sentence about it', () => {
    expect(misled('git bisect run bun run x -- verify --only <step>')).toHaveLength(1);
    // The flag of the command after it is not its own.
    for (const next of ['&& echo --cwd', '; bun run x -- dev --cwd app', '| tee --cwd'])
      expect(misled(`bun run x -- verify ${next}`), next).toHaveLength(1);
    expect(misled('`bun run x -- verify --only e2e --json --cwd examples/dummy`')).toEqual([]);
    expect(misled('`bun run x -- verify merge a.json b.json`')).toEqual([]);
    expect(misled('`bun run x -- verify` at the root answers `X_NOT_IN_APP`')).toEqual([]);
  });
});
