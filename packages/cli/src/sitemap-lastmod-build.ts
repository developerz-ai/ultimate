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
  IMAGE_RECORD,
  isoOf,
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

/** Whatever an earlier run left at `path` is not this checkout's word on its pages. */
export async function dropLastmodRecord(root: string, path: string): Promise<void> {
  const record = Bun.file(join(root, path));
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

const NEWEST_COMMIT = ['git', 'rev-parse', '--verify', 'HEAD'] as const;
/** What `commit` holds under the app's root, by path from it: `<mode> blob <id>\t<path>` each. */
const treeOf = (commit: string): readonly string[] => ['git', 'ls-tree', '-r', '-z', commit];

/** Without either answer, a page that is no commit's would be given the date of one. */
const unlisted = (argv: readonly string[]): Undated => ({
  cause: `git ${argv[1]} failed, so which pages are as their commit has them is not known, and no page's date was recorded`,
  fix: `${argv.map(quoteArg).join(' ')}   # says why; then the same build again`,
});

/** The id of each file's content, out of what `treeOf` printed. */
function blobsIn(printed: string): ReadonlyMap<string, string> {
  const blobs = new Map<string, string>();
  for (const entry of printed.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab > 0) blobs.set(entry.slice(tab + 1), entry.slice(entry.lastIndexOf(' ', tab) + 1, tab));
  }
  return blobs;
}

/** Whether git stores `bytes` under `id`, or would: a checkout may write CRLF where it keeps LF. */
function isBlob(bytes: Uint8Array, id: string): boolean {
  const idOf = (content: Uint8Array): string =>
    new Bun.CryptoHasher(id.length === 64 ? 'sha256' : 'sha1')
      .update(`blob ${String(content.byteLength)}\0`)
      .update(content)
      .digest('hex');
  if (idOf(bytes) === id) return true;
  // latin1: one character a byte, so nothing but the line endings changes.
  const text = Buffer.from(bytes).toString('latin1').replaceAll('\r\n', '\n');
  return idOf(Buffer.from(text, 'latin1')) === id;
}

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
export async function writeLastmodRecord(
  root: string,
  path: string,
  git: Git,
): Promise<RecordedPages | Undated> {
  // One commit for every question: a page is dated when the bytes read here are that commit's, and
  // the image takes the date for those bytes alone, whatever is saved or committed meanwhile.
  const commit = (await git(NEWEST_COMMIT))?.trim();
  if (commit === undefined) return unlisted(NEWEST_COMMIT);
  const tree = await git(treeOf(commit));
  if (tree === undefined) return unlisted(treeOf(commit));
  const blobs = blobsIn(tree);
  const files = [...new Set(routeEntries().map((entry) => entry.file))].sort();
  const pages: { file: string; lastmod: string; revision: string }[] = [];
  const undated: string[] = [];
  const failed: string[] = [];
  for (let from = 0; from < files.length; from += AT_ONCE) {
    await Promise.all(
      files.slice(from, from + AT_ONCE).map(async (file) => {
        const source = Bun.file(join(root, file));
        // A mounted page names no file of the app's.
        if (!(await source.exists())) return;
        const bytes = await source.bytes();
        const blob = blobs.get(file);
        if (blob === undefined || !isBlob(bytes, blob)) {
          undated.push(file);
          return;
        }
        const said = await git(gitDateArgs(file, commit));
        const lastmod = isoOf(said ?? '');
        if (said === undefined) failed.push(file);
        else if (lastmod === undefined) undated.push(file);
        else pages.push({ file, lastmod, revision: revisionOf(bytes) });
      }),
    );
  }
  if (failed.length > 0) return unanswered(failed.sort());
  pages.sort((a, b) => (a.file < b.file ? -1 : 1));
  const record = Object.fromEntries(
    pages.map(({ file, lastmod, revision }) => [file, { date: lastmod, revision }]),
  );
  await Bun.write(join(root, path), `${JSON.stringify(record, null, 2)}\n`);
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
    if (image) await dropLastmodRecord(root, IMAGE_RECORD);
  };
  // A build that was killed left one: its dates are not from this checkout, whatever comes of ours.
  await release();
  const warned = ({ cause, fix }: Undated): BuildLastmod => ({
    warnings: [`${cause} — fix: ${fix}`],
    release,
  });
  const asked = await lastmodAsked(root);
  // The builder's to refuse, not this one's: it may hold what this host lacks. Never in silence.
  if (typeof asked === 'object') return warned(asked);
  if (asked !== 'git') return { warnings: [], release };
  const git = gitAt(root, runner);
  const missing = await historyMissing(git);
  if (missing !== undefined) return warned(missing);
  const recorded = image ? await writeLastmodRecord(root, IMAGE_RECORD, git) : undefined;
  if (recorded !== undefined && 'cause' in recorded) return warned(recorded);
  return { warnings: [], release };
}
