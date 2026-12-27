// `x build --record-lastmod`: the git date of every page, written for an image `x` does not build
// (docker/build-push-action, a `docker build` of the app's own). It is that step's whole job, so
// what `x build --target docker` warns about is refused here: the image would be undated in silence.

import { errorDocsUrl } from '@ultimat3/core';
import { loadApp } from './app-load';
import type { Runner } from './exec';
import { msg } from './messages';
import type { CommandResult, Finding } from './output';
import { IMAGE_RECORD, LASTMOD_RECORD } from './sitemap-lastmod';
import type { Undated } from './sitemap-lastmod-build';
import {
  dropLastmodRecord,
  gitAt,
  historyMissing,
  lastmodAsked,
  writeLastmodRecord,
} from './sitemap-lastmod-build';

const refused = (findings: readonly Finding[]): CommandResult => ({
  ok: false,
  command: 'build',
  summary: msg('cli.build.failed', { target: LASTMOD_RECORD }),
  findings,
});

const undated = ({ cause, fix }: Undated): CommandResult =>
  refused([{ code: 'X_BUILD_FAILED', cause, fix, docs: errorDocsUrl('X_BUILD_FAILED') }]);

export async function recordLastmod(root: string, runner: Runner): Promise<CommandResult> {
  // First, so that no refusal below leaves an earlier run's dates for the image to copy.
  await dropLastmodRecord(root, LASTMOD_RECORD);
  // A killed docker build's too: the image would take it for its own and read it before this one.
  await dropLastmodRecord(root, IMAGE_RECORD);
  const asked = await lastmodAsked(root);
  if (typeof asked === 'object') return undated(asked);
  if (asked !== 'git') {
    return undated({
      cause: `seo.sitemap.lastmod is '${asked}', so no process would read the dates git has: set it to 'git' in app.config.ts first`,
      fix: "x build --record-lastmod   # with seo: { sitemap: { lastmod: 'git' } } in app.config.ts",
    });
  }
  const git = gitAt(root, runner);
  const missing = await historyMissing(git);
  if (missing !== undefined) return undated(missing);
  // A page that does not import is no route, so its date would be missing without a word.
  const { findings } = await loadApp(root);
  if (findings.length > 0) return refused(findings);

  const recorded = await writeLastmodRecord(root, LASTMOD_RECORD, git);
  if ('cause' in recorded) return undated(recorded);
  return {
    ok: true,
    command: 'build',
    summary: msg('cli.build.done', { target: LASTMOD_RECORD }),
    data: { artifact: LASTMOD_RECORD, pages: recorded.pages, undated: recorded.undated },
    lines: [
      ...recorded.pages.map(({ file, lastmod }) => `  dated    ${lastmod}  ${file}`),
      ...recorded.undated.map((file) => `  undated  ${file}`),
    ],
  };
}
