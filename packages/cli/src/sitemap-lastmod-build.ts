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
import { quoteArg } from './shell-quote';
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

/** Why no page of this checkout is given a date, and what gives them one. */
export interface Undated {
  readonly cause: string;
  readonly fix: string;
}

export interface BuildLastmod {
  /** One line when no page is dated from this checkout. */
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

/** What git printed, `undefined` for a call that failed. */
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
  /** Files of the app's own that git holds no commit of, as they are now. */
  readonly undated: readonly string[];
}

/** Every file that differs from its commit, staged or not, by its path from the app's root. */
const EDITED = ['git', 'diff', '--name-only', '--relative', '-z', 'HEAD'] as const;
/** Every file the commit has. A page deleted once and written again is in no diff, and has a log. */
const HELD = ['git', 'ls-tree', '-r', '--name-only', '-z', 'HEAD'] as const;

/** Without either list, a page that is no commit's would be given the date of one. */
const unlisted = (argv: readonly string[]): Undated => ({
  cause: `git ${argv[1]} failed, so which pages are as their commit has them is not known, and no page's date was recorded`,
  fix: `${argv.map(quoteArg).join(' ')}   # says why; then the same build again`,
});

/** A `git log` that failed is no page without a commit, and a record short of it says it is one. */
const unanswered = (files: readonly string[]): Undated => {
  const [first = ''] = files;
  const rest = files.length > 1 ? ` and ${files.length - 1} more` : '';
  return {
    cause: `git log failed for ${first}${rest}, so no page's date was recorded`,
    fix: `${gitDateArgs(first).map(quoteArg).join(' ')}   # says why; then the same build again`,
  };
};

/**
 * Asked after the app is loaded: the pages dated are the route table's. The record's one writer, and
 * it writes none when git did not answer for a page: every page's date, or no record.
 */
export async function writeLastmodRecord(root: string, git: Git): Promise<RecordedPages | Undated> {
  const revisions = new Map<string, string>();
  for (const { file } of routeEntries()) {
    const source = Bun.file(join(root, file));
    // A mounted page names no file of the app's.
    if (!revisions.has(file) && (await source.exists())) {
      revisions.set(file, revisionOf(await source.bytes()));
    }
  }
  // In this order: the bytes, then which of them are no commit's, then the dates. A page edited or
  // committed in between has other bytes in the image, and so no date there; asked for earlier, an
  // older date could be recorded for the newer bytes.
  const [differs, has] = await Promise.all([git(EDITED), git(HELD)]);
  if (differs === undefined) return unlisted(EDITED);
  if (has === undefined) return unlisted(HELD);
  const edited = new Set(differs.split('\0'));
  const held = new Set(has.split('\0'));
  const isCommitted = (file: string): boolean => held.has(file) && !edited.has(file);
  const files = [...revisions].sort(([a], [b]) => (a < b ? -1 : 1));
  const pages: { file: string; lastmod: string; revision: string }[] = [];
  const undated = files.map(([file]) => file).filter((file) => !isCommitted(file));
  const failed: string[] = [];
  const committed = files.filter(([file]) => isCommitted(file));
  for (let from = 0; from < committed.length; from += AT_ONCE) {
    await Promise.all(
      committed.slice(from, from + AT_ONCE).map(async ([file, revision]) => {
        const said = await git(gitDateArgs(file));
        const lastmod = isoOf(said ?? '');
        if (said === undefined) failed.push(file);
        else if (lastmod === undefined) undated.push(file);
        else pages.push({ file, lastmod, revision });
      }),
    );
  }
  if (failed.length > 0) return unanswered(failed.sort());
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
  const recorded = image ? await writeLastmodRecord(root, git) : undefined;
  if (recorded !== undefined && 'cause' in recorded) return warned(recorded);
  return { warnings: [], release };
}
