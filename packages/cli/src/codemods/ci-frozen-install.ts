// 33.2.0: CI installs the committed bun.lock or stops. Bun 1.5 rewrites a stale one under `CI=true`
// and exits 0, so the gate went green and the image build, frozen, was the first to refuse it.
// `bin/setup.ts` asks for it on a runner alone; ci.yml's own `bun install` steps always do.

import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { editSnippets, mergeResults } from './engine-edits';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const SETUP = 'bin/setup.ts';
const PLAIN = "await bun('install');\n";

export const FROZEN_SETUP_EDIT = {
  from: PLAIN,
  to: `// A runner installs what is committed or stops: Bun 1.5 rewrites a stale bun.lock there and exits 0,
// and the image build, frozen too, is then the first to refuse it. On a laptop a package.json that
// moved is the work in progress, and this is the install that records it.
const onCi = !['', '0', 'false'].includes(process.env['CI'] ?? '');
await bun('install', ...(onCi ? ['--frozen-lockfile'] : []));
`,
};

/** A step that is `bun install` and nothing else, as a list item or a named step's `run:`. */
const INSTALL_STEP = /^([ \t]*(?:- )?run: bun install)[ \t]*$/gm;

async function workflow(app: CodemodApp): Promise<CodemodResult> {
  const text = await app.read(CI_WORKFLOW_PATH);
  const next = text?.replace(INSTALL_STEP, '$1 --frozen-lockfile');
  if (next === undefined || next === text) return NOTHING;
  await app.write(CI_WORKFLOW_PATH, next);
  return { changed: [CI_WORKFLOW_PATH], skipped: [] };
}

async function setup(app: CodemodApp): Promise<CodemodResult> {
  const text = await app.read(SETUP);
  if (text?.includes(PLAIN) !== true) return NOTHING;
  if (/\bonCi\b/.test(text)) {
    const reason = `it binds an onCi of its own, so its install was left alone: pass '--frozen-lockfile' to bun('install') when CI is set`;
    return { changed: [], skipped: [{ path: SETUP, reason }] };
  }
  return editSnippets(app, SETUP, [FROZEN_SETUP_EDIT]);
}

export const codemod: Codemod = {
  id: 'ci-frozen-install',
  since: '33.2.0',
  summary: `CI installs with --frozen-lockfile: ${CI_WORKFLOW_PATH}'s bun install steps, and ${SETUP} when CI is set`,
  run: async (app) => mergeResults([await setup(app), await workflow(app)]),
};
