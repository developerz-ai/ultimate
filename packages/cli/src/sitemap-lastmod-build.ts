// What a build does for `seo.sitemap.lastmod: 'git'`. The build has the work tree and the image it
// makes never does, so each route file's git date goes into the build context in a file. `x build`
// takes it out of the source tree again when its image has its copy; `sitemap-lastmod-record.ts`
// leaves it there for a builder `x` does not run.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { SitemapLastmod } from '@ultimat3/core';
import { renderThrowable } from '@ultimat3/core';
import { routeEntries } from '@ultimat3/render';
import type { Runner } from './exec';
import { loadSiteSettings } from './site-config';
import {
  gitDateArgs,
  historyOf,
  isoOf,
  LASTMOD_RECORD,
  revisionOf,
  SHALLOW_QUESTION,
  UNDATED,
} from './sitemap-lastmod';

/** Why no page of this checkout has a date, and what gives them one. */
export interface Undated {
  readonly cause: string;
  readonly fix: string;
}

export interface BuildLastmod {
  /** One line when no page can be dated from this checkout. */
  readonly warnings: readonly string[];
  /** Removes the record. Call it however the build ended. */
  readonly release: () => Promise<void>;
}

/** `git log` children at once. */
const AT_ONCE = 8;

/** Whatever a build left here is not this checkout's word on its pages. */
export async function dropLastmodRecord(root: string): Promise<void> {
  const record = Bun.file(join(root, LASTMOD_RECORD));
  if (await record.exists()) await record.delete();
}

type Git = (argv: readonly string[]) => Promise<string | undefined>;

export const gitAt =
  (root: string, runner: Runner): Git =>
  async (argv) => {
    // No `git` on this machine is no history, exactly as in the process that serves the sitemap.
    const done = await runner(argv, { cwd: root }).catch(() => undefined);
    return done?.ok === true ? done.stdout : undefined;
  };

/** `seo.sitemap.lastmod`, or why nobody can say what it is. */
export async function lastmodAsked(root: string): Promise<SitemapLastmod | Undated> {
  try {
    return (await loadSiteSettings(root)).sitemap.lastmod;
  } catch (error) {
    return {
      cause: `app.config.ts did not load, so no page was dated: ${renderThrowable(error)}`,
      fix: 'x doctor --json',
    };
  }
}

/** Why git cannot date a page here, or `undefined` when it can. */
export async function historyMissing(git: Git): Promise<Undated | undefined> {
  const history = historyOf(await git(SHALLOW_QUESTION));
  return history === 'whole' ? undefined : UNDATED[history];
}

export interface RecordedPages {
  readonly pages: readonly { readonly file: string; readonly lastmod: string }[];
  /** Files of the app's own that git holds no commit of. */
  readonly undated: readonly string[];
}

/** Asked after the app is loaded: the pages dated are the route table's. The record's one writer. */
export async function writeLastmodRecord(root: string, git: Git): Promise<RecordedPages> {
  const files = [...new Set(routeEntries().map((entry) => entry.file))].sort();
  const pages: { file: string; lastmod: string; revision: string }[] = [];
  const undated: string[] = [];
  for (let from = 0; from < files.length; from += AT_ONCE) {
    await Promise.all(
      files.slice(from, from + AT_ONCE).map(async (file) => {
        const source = Bun.file(join(root, file));
        // A mounted page names no file of the app's.
        if (!(await source.exists())) return;
        // Before the date is asked for: a page committed in between then has none in the image, whose
        // bytes are others, where the older date with the newer bytes would have been taken.
        const revision = revisionOf(await source.bytes());
        const lastmod = isoOf((await git(gitDateArgs(file))) ?? '');
        if (lastmod === undefined) undated.push(file);
        else pages.push({ file, lastmod, revision });
      }),
    );
  }
  pages.sort((a, b) => (a.file < b.file ? -1 : 1));
  const record = Object.fromEntries(
    pages.map(({ file, lastmod, revision }) => [file, { date: lastmod, revision }]),
  );
  await Bun.write(join(root, LASTMOD_RECORD), `${JSON.stringify(record, null, 2)}\n`);
  return { pages: pages.map(({ file, lastmod }) => ({ file, lastmod })), undated: undated.sort() };
}

/**
 * Asked once per build, after the app is loaded. `image` is whether the target copies the tree
 * somewhere without its history; the static export reads git itself, and only has to say when it
 * cannot.
 *
 * Two builds of one tree write the same bytes, and the first to end removes them: the other's image
 * may then hold no dates, never a wrong one.
 */
export async function lastmodForBuild(
  root: string,
  image: boolean,
  runner: Runner,
): Promise<BuildLastmod> {
  const release = async (): Promise<void> => {
    if (image) await dropLastmodRecord(root);
  };
  const warned = ({ cause, fix }: Undated): BuildLastmod => ({
    warnings: [`${cause} — fix: ${fix}`],
    release,
  });
  const asked = await lastmodAsked(root);
  // The builder's to refuse, not this one's: it may hold what this host lacks. Never in silence.
  if (typeof asked === 'object') return warned(asked);
  if (asked !== 'git') return { warnings: [], release };
  // A build that was killed left one: these dates are not from this checkout.
  await release();
  const git = gitAt(root, runner);
  const missing = await historyMissing(git);
  if (missing !== undefined) return warned(missing);
  if (image) await writeLastmodRecord(root, git);
  return { warnings: [], release };
}
