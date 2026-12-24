// `x doctor`'s and `x upgrade`'s superseded workarounds: every note in an app's source or docs
// that names a workaround the framework has since retired (`superseded.ts`), as a warning with the
// edit that retires it. A warning and never the verdict: an app that upgrades with no change keeps
// a green doctor on `main` (`X_BREAKING_ON_MAIN`).

// why: Bun exposes no path-join primitive; Bun.file takes one already joined.
import { join } from 'node:path';
import { errorDocsUrl } from '@ultimat3/core';
import { forkedGuardFinding, retirableForks } from './doctor-superseded-forks';
import type { Finding } from './output';
import { eachSourceFile, isVendored, sortedPosix } from './source-files';
import type { SupersededWorkaround } from './superseded';
import { SUPERSEDED_WORKAROUNDS } from './superseded';
import type { SupersededHit } from './superseded-match';
import { matchSuperseded } from './superseded-match';

export const SUPERSEDED_WORKAROUND = 'X_SUPERSEDED_WORKAROUND';

/**
 * Beyond the gate's source set, where workarounds live that no gate step reads: an app's gaps list
 * (markdown), `bin/` (a terminator, a gate wrapper, any script with or without an extension), the
 * manifests (a patch on a framework package), each `bunfig.toml` and a workspace's own preload,
 * and CI (a symlink step).
 */
const EXTRA_GLOBS = [
  'bin/**/*',
  '*.md',
  'docs/**/*.md',
  'package.json',
  '{apps,packages}/*/package.json',
  'bunfig.toml',
  '{apps,packages}/*/bunfig.toml',
  'packages/*/*.ts',
  'packages/*/test/**/*.ts',
  'scripts/**/*.sh',
  '.github/workflows/*.{yml,yaml}',
] as const;

/** Every file the scan reads, each once: the gate's own source set, then `EXTRA_GLOBS`. */
export async function supersededPaths(root: string): Promise<readonly string[]> {
  const paths: string[] = [];
  for await (const path of eachSourceFile(root)) paths.push(path);
  const seen = new Set(paths);
  for (const pattern of EXTRA_GLOBS) {
    const found: string[] = [];
    for await (const path of new Bun.Glob(pattern).scan({ cwd: root, absolute: false })) {
      if (!isVendored(path) && !seen.has(path)) found.push(path);
    }
    for (const path of sortedPosix(found)) seen.add(path);
    paths.push(...sortedPosix(found));
  }
  return paths;
}

/** How much of a file is read to tell a compiled binary from a script before reading the rest. */
const SNIFF_BYTES = 8192;

/**
 * The file's text, or undefined for a binary: a NUL in its first `SNIFF_BYTES` is one, and no
 * source, note or script carries one. `bin/**` holds compiled helpers beside the scripts, and one
 * read whole is megabytes of text handed to every matcher for nothing.
 */
async function textOf(path: string): Promise<string | undefined> {
  const file = Bun.file(path);
  const head = await file.slice(0, SNIFF_BYTES).bytes();
  if (head.includes(0)) return undefined;
  return head.byteLength < SNIFF_BYTES ? new TextDecoder().decode(head) : file.text();
}

/** One hit as a warning: the cause names the replacement and the version that shipped it. */
export function supersededFinding(hit: SupersededHit, row: SupersededWorkaround): Finding {
  return {
    code: SUPERSEDED_WORKAROUND,
    cause: `${hit.at} keeps the '${row.id}' workaround; ${row.replacement} shipped in ${row.shippedIn}`,
    fix: row.fix,
    docs: errorDocsUrl(SUPERSEDED_WORKAROUND),
    at: hit.at.replace(/:\d+$/, ''),
  };
}

/**
 * The seam `x upgrade` calls too: every superseded workaround under `root`, as warnings, in file
 * order, then the guard forks a shipped guard can take over from (`doctor-superseded-forks.ts`).
 * `rows` defaults to the table; a test passes its own.
 */
export async function supersededFindings(
  root: string,
  rows: readonly SupersededWorkaround[] = SUPERSEDED_WORKAROUNDS,
): Promise<readonly Finding[]> {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const findings: Finding[] = [];
  for (const path of await supersededPaths(root)) {
    const text = await textOf(join(root, path));
    if (text === undefined) continue;
    for (const hit of matchSuperseded(path, text, rows)) {
      const row = byId.get(hit.id);
      if (row !== undefined) findings.push(supersededFinding(hit, row));
    }
  }
  const forks = forkedGuardFinding(await retirableForks(root));
  if (forks !== undefined) {
    const docs = errorDocsUrl(SUPERSEDED_WORKAROUND);
    findings.push({ code: SUPERSEDED_WORKAROUND, ...forks, docs });
  }
  return findings;
}
