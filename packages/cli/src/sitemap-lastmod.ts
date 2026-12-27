// A sitemap `<lastmod>` per route source file — `seo.sitemap.lastmod` in `app.config.ts`. Read once
// per file per process: the running web role answers `/sitemap.xml` per request, and a `git log`
// per route per request is a subprocess per crawler hit for a date that changes on deploy.

// why: Bun has no synchronous stat, and `Bun.file(missing).lastModified` answers a garbage date
// (measured: year 144683) instead of refusing — the sitemap is built synchronously per route, and
// `Bun.file()` reads no bytes synchronously either.
import { readFileSync, statSync } from 'node:fs';
// why: Bun exposes no path-join primitive, and the route file is app-root-relative.
import { join } from 'node:path';
import type { SitemapLastmod } from '@ultimat3/core';
import { isJsonObject, logger } from '@ultimat3/core';
import { quoteArg } from './shell-quote';

/**
 * Where `x build --record-lastmod` leaves each route file's git date for an image that has no history
 * (`sitemap-lastmod-build.ts`). App-root-relative, and beside the pages it dates: `.x/` and
 * `node_modules/` are what every ignore file keeps out of the build context.
 */
export const LASTMOD_RECORD = 'apps/web/.sitemap-lastmod.json';
/**
 * `x build --target docker`'s own: it is taken away when that build ends, and the other one stays.
 * One a killed build left goes with the next build of either kind.
 */
export const IMAGE_RECORD = 'apps/web/.sitemap-lastmod.image.json';

/** The moment this process first built a sitemap — `'build'`'s one timestamp for every URL. */
let builtAt: string | undefined;

const cache = new Map<string, string | undefined>();

/** One `git` over one path; a synchronous wait past this blocks the request serving it. */
const GIT_DATE_TIMEOUT_MS = 5_000;

/**
 * The `<lastmod>` for one route file, W3C Datetime (ISO 8601, UTC), or `undefined` when the source
 * yields none — a sitemap entry without `<lastmod>` is valid, a wrong one misleads a crawler.
 *
 * `'git'` is the file's last commit, or the date the build recorded where there is no history to
 * ask. Never the mtime: in an image that is when the image was built, for every page at once.
 */
export function lastmodOf(file: string, mode: SitemapLastmod, root: string): string | undefined {
  if (mode === 'none') return undefined;
  if (mode === 'build') {
    builtAt ??= new Date().toISOString();
    return builtAt;
  }
  const key = `${mode}\u0000${root}\u0000${file}`;
  if (cache.has(key)) return cache.get(key);
  const value = mode === 'mtime' ? mtimeOf(join(root, file)) : gitSource(root)(file);
  cache.set(key, value);
  return value;
}

/** Test seam: forget every date read, so a test can move a file's clock. */
export function resetLastmodCache(): void {
  cache.clear();
  sources.clear();
  builtAt = undefined;
}

/** Why a checkout dates nothing: the history git holds there, when it is not the whole one. */
export type NoHistory = 'shallow' | 'none';

/** What `git rev-parse --is-shallow-repository` printed, `undefined` for a git that did not answer. */
export const historyOf = (printed: string | undefined): NoHistory | 'whole' =>
  printed?.trim() === 'false' ? 'whole' : printed?.trim() === 'true' ? 'shallow' : 'none';

export const SHALLOW_QUESTION = ['git', 'rev-parse', '--is-shallow-repository'] as const;

/** Said once, by the build that records no date and by the process that finds none. */
export const UNDATED: Readonly<
  Record<NoHistory, { readonly cause: string; readonly fix: string }>
> = {
  shallow: {
    cause:
      "seo.sitemap.lastmod is 'git' and this clone is shallow: git dates a file at the oldest commit it holds, so no page gets a <lastmod>",
    fix: 'git fetch --unshallow',
  },
  none: {
    cause:
      "seo.sitemap.lastmod is 'git' and there is no git work tree here, nor a date the build recorded, so no page gets a <lastmod>",
    fix: 'x build --record-lastmod   # from a full clone, then the image build; x build --target docker does both',
  },
};

/** `file`'s git date under one root: which of the two places answers is decided once. */
type DateOf = (file: string) => string | undefined;

const sources = new Map<string, DateOf>();

function gitSource(root: string): DateOf {
  const known = sources.get(root);
  if (known !== undefined) return known;
  const history = historyOf(git(SHALLOW_QUESTION, root));
  // One record counts, the one of the build that made this image: a page it left out has no date,
  // whatever the other says, which may be from before it.
  const record = recordAt(join(root, IMAGE_RECORD)) ?? recordAt(join(root, LASTMOD_RECORD));
  if (history !== 'whole' && record === undefined) {
    logger.warn('seo.sitemap.undated', UNDATED[history]);
  }
  let told = false;
  const dateOf: DateOf = (file) => {
    const said = history === 'whole' ? git(gitDateArgs(file), root) : '';
    const date = isoOf(said ?? '') ?? recordedDate(file, root, record);
    if (said === undefined && date === undefined && !told) {
      told = true;
      logger.warn('seo.sitemap.undated', {
        cause: `git log failed for ${file}, so it gets no <lastmod>, nor does any other page it fails for`,
        fix: `${gitDateArgs(file).map(quoteArg).join(' ')}   # says why`,
      });
    }
    return date;
  };
  sources.set(root, dateOf);
  return dateOf;
}

/** One git answer, synchronously: `undefined` for no binary, no work tree, or one that wedged. */
function git(argv: readonly string[], root: string): string | undefined {
  try {
    const run = Bun.spawnSync([...argv], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: GIT_DATE_TIMEOUT_MS,
    });
    return run.exitCode === 0 ? run.stdout.toString() : undefined;
  } catch {
    // No `git` binary on PATH: no date, never a sitemap that cannot be served.
    return undefined;
  }
}

/**
 * The command that dates one file as of `commit`; the build asks it through its own runner. The path
 * is that file's alone: git reads `[slug]` as a pattern, and dated the page by a newer `s/page.tsx`.
 */
export const gitDateArgs = (file: string, commit = 'HEAD'): readonly string[] => [
  'git',
  '--literal-pathspecs',
  'log',
  '-1',
  '--format=%cI',
  commit,
  '--',
  file,
];

/** What ties a recorded date to the bytes it was read for. */
export const revisionOf = (source: string | Uint8Array): string =>
  new Bun.CryptoHasher('sha256').update(source).digest('hex');

type LastmodRecord = Readonly<Record<string, unknown>>;

function recordAt(path: string): LastmodRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    // Not there (an image built by `docker build` itself) or not JSON: no date is known.
    return undefined;
  }
}

/**
 * The recorded date, for the very bytes it was recorded of. A build that was killed leaves its
 * record in the tree, and the page may have changed by the time something copies it.
 */
function recordedDate(
  file: string,
  root: string,
  record: LastmodRecord | undefined,
): string | undefined {
  const entry = record !== undefined && Object.hasOwn(record, file) ? record[file] : undefined;
  if (!isJsonObject(entry) || typeof entry['date'] !== 'string') return undefined;
  try {
    const same = entry['revision'] === revisionOf(readFileSync(join(root, file)));
    return same ? isoOf(entry['date']) : undefined;
  } catch {
    return undefined;
  }
}

function mtimeOf(path: string): string | undefined {
  try {
    const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    return modified !== undefined && Number.isFinite(modified) && modified > 0
      ? new Date(modified).toISOString()
      : undefined;
  } catch {
    return undefined;
  }
}

export function isoOf(text: string): string | undefined {
  const time = Date.parse(text.trim());
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}
