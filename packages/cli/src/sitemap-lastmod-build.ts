// What `x build` does for `seo.sitemap.lastmod: 'git'`. The build has the work tree and the image it
// makes never does, so each route file's git date goes into the build context in a file, and comes
// back out of the source tree when the image has its copy.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { SitemapLastmod } from '@ultimat3/core';
import { renderThrowable } from '@ultimat3/core';
import { routeEntries } from '@ultimat3/render';
import { loadApp } from './app-load';
import type { CommandContext } from './command';
import { BadFlagError } from './errors';
import type { Runner } from './exec';
import { msg } from './messages';
import type { CommandResult } from './output';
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

export interface BuildLastmod {
  /** Present only when this call wrote the record. */
  readonly artifact?: string;
  /** One line when no page can be dated from this checkout. */
  readonly warnings: readonly string[];
  /** Removes the record. Call it however the build ended. */
  readonly release: () => Promise<void>;
}

/** `git log` children at once. */
const AT_ONCE = 8;

/**
 * Asked once per build, after the app is loaded: the pages dated are the route table's. `image` is
 * whether the target copies the tree somewhere without its history; the static export reads git
 * itself, and only has to say when it cannot.
 *
 * Two builds of one tree write the same bytes, and the first to end removes them: the other's image
 * may then hold no dates, never a wrong one.
 */
export async function lastmodForBuild(
  root: string,
  image: boolean,
  runner: Runner,
): Promise<BuildLastmod> {
  const path = join(root, LASTMOD_RECORD);
  const release = async (): Promise<void> => {
    if (image && (await Bun.file(path).exists())) await Bun.file(path).delete();
  };
  const git = async (argv: readonly string[]): Promise<string | undefined> => {
    // No `git` on this machine is no history, exactly as in the process that serves the sitemap.
    const done = await runner(argv, { cwd: root }).catch(() => undefined);
    return done?.ok === true ? done.stdout : undefined;
  };
  let mode: SitemapLastmod;
  try {
    mode = (await loadSiteSettings(root)).sitemap.lastmod;
  } catch (error) {
    // The builder's to refuse, not this one's: it may hold what this host lacks. Never in silence.
    const why = `app.config.ts did not load, so no page was dated: ${renderThrowable(error)}`;
    return { warnings: [`${why} — fix: x doctor --json`], release };
  }
  if (mode !== 'git') return { warnings: [], release };
  // A build that was killed left one: these dates are not from this checkout.
  await release();
  const history = historyOf(await git(SHALLOW_QUESTION));
  if (history !== 'whole') {
    const { cause, fix } = UNDATED[history];
    return { warnings: [`${cause} — fix: ${fix}`], release };
  }
  if (!image) return { warnings: [], release };

  const files = [...new Set(routeEntries().map((entry) => entry.file))].sort();
  const dated: [string, { date: string; revision: string }][] = [];
  for (let from = 0; from < files.length; from += AT_ONCE) {
    const found = await Promise.all(
      files.slice(from, from + AT_ONCE).map(async (file) => {
        const source = Bun.file(join(root, file));
        const date = isoOf((await git(gitDateArgs(file))) ?? '');
        // A mounted page names no file of the app's, and one never committed has no date.
        return date === undefined || !(await source.exists())
          ? []
          : [[file, { date, revision: revisionOf(await source.bytes()) }] as const];
      }),
    );
    for (const [file, entry] of found.flat()) dated.push([file, entry]);
  }
  await Bun.write(path, `${JSON.stringify(Object.fromEntries(dated), null, 2)}\n`);
  return { warnings: [], release, artifact: path };
}

/** External builders consume the working tree later, so this command deliberately keeps its record. */
export async function prepareSitemapLastmod(
  root: string,
  ctx: CommandContext,
): Promise<CommandResult> {
  for (const flag of ['tag', 'out', 'platform', 'preflight', 'capture']) {
    if (!ctx.args.flags.has(flag)) continue;
    throw new BadFlagError({
      flag,
      command: 'build',
      reason: '--sitemap-lastmod-only prepares dates and runs no builder or preflight',
      fix: 'x build --sitemap-lastmod-only',
    });
  }
  // A failed load must not leave an older, apparently complete route record for a later COPY.
  const path = join(root, LASTMOD_RECORD);
  if (await Bun.file(path).exists()) await Bun.file(path).delete();
  const loaded = await loadApp(root);
  const record = loaded.findings.length === 0
    ? await lastmodForBuild(root, true, ctx.runner)
    : { warnings: [], artifact: undefined };
  const { artifact, warnings } = record;
  return {
    ok: loaded.findings.length === 0,
    command: 'build',
    summary: msg(artifact === undefined ? 'cli.build.lastmodNone' : 'cli.build.lastmodPrepared', {
      path: artifact ?? '',
    }),
    findings: loaded.findings,
    data: {
      target: 'docker',
      sitemapLastmodOnly: true,
      ...(artifact === undefined ? {} : { artifact }),
      ...(warnings.length === 0 ? {} : { warnings }),
    },
    lines: [
      ...(artifact === undefined ? [] : [msg('cli.file.added', { path: artifact })]),
      ...warnings.map((warning) => `! ${warning}`),
    ],
  };
}
