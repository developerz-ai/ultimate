// 31.40.0: the `undeclared-env` guard ships, so CLAUDE.md's table names it on an Env row,
// under the Runtime row. Prose: it lands where that row stands as `x new` wrote it, is listed where
// the app reworded that row, and is left alone where one names the guard already.

import { editBrief } from './agents-doc-row';
import type { Codemod } from './codemod';
import type { SnippetEdit } from './engine-edits';

const RUNTIME =
  "| Runtime | every Bun pin — `packageManager`, `.bun-version`, CI's `bun-version:`, the image's `FROM oven/bun:` — names the version `engines.bun` declares, and an image builds on a digest | `runtime-pin` |";

/** Terse on purpose: a shaped app's CLAUDE.md sits within bytes of `AGENTS_MD_MAX_BYTES`. */
export const ENVIRONMENT_ROW = '| Env | declared in `envSchema` | `undeclared-env` |';

export const DOCS_ENV_GUARD_EDITS: readonly SnippetEdit[] = [
  {
    from: RUNTIME,
    to: `${RUNTIME}\n${ENVIRONMENT_ROW}`,
    optional: true,
    owes: (text) => !text.includes('`undeclared-env`'),
  },
];

export const codemod: Codemod = {
  id: 'docs-env-guard',
  since: '31.40.0',
  summary: "CLAUDE.md's table names the undeclared-env guard on an Env row",
  async run(app) {
    if ((await app.read('CLAUDE.md'))?.includes('`undeclared-env`') === true) {
      return { changed: [], skipped: [] };
    }
    return editBrief(app, DOCS_ENV_GUARD_EDITS);
  },
};
