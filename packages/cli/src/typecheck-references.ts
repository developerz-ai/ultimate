// After `tsc -b`: each TS6305 read back as the project that needs rebuilding (#1408). tsc trusts
// a build info whose declaration output is gone and blames every importer instead; its own line
// names the output and source, so this maps the source to its project and build info rather than
// predicting what tsc will do.

// why: Bun ships no path primitives; `dirname`/`join`/`resolve` place each config and the
// directory it emits into.
import { dirname, join, resolve } from 'node:path';
import { errorDocsUrl, trimTrailingSlashes } from '@ultimat3/core';
import type { Finding } from './output';
import { posixRelative, toPosix } from './posix-path';
import { quoteArg } from './shell-quote';
import { buildInfoPath, createTsconfigReader, readTsconfig } from './tsconfig-effective';

/** One TS6305: the declaration tsc wanted and the source it should have been built from. */
export interface MissingDeclaration {
  readonly output: string;
  readonly source: string;
}

/** tsc's message, in both `--pretty false` and `--pretty` (whose colour codes are stripped first). */
const TS6305 = /error TS6305: Output file '([^']+)' has not been built from source file '([^']+)'/g;

// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC is exactly what a colour code opens with
const ANSI = /\u001b\[[0-9;]*m/g;

/** Every distinct TS6305 in `output`, in the order tsc printed them. */
export function missingDeclarations(output: string): readonly MissingDeclaration[] {
  const seen = new Map<string, MissingDeclaration>();
  for (const match of output.replace(ANSI, '').matchAll(TS6305)) {
    const [, out, source] = match;
    if (out !== undefined && source !== undefined && !seen.has(out)) {
      seen.set(out, { output: out, source });
    }
  }
  return [...seen.values()];
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** A reference's `path` names a directory (its `tsconfig.json`) or the config file itself. */
async function configOf(from: string, path: string): Promise<string> {
  const target = resolve(dirname(from), path);
  return (await Bun.file(target).exists()) && target.endsWith('.json')
    ? target
    : join(target, 'tsconfig.json');
}

/** Every config the root's reference graph reaches, the root's own included. */
export async function referenceGraph(root: string): Promise<readonly string[]> {
  const seen = new Set<string>();
  const queue = [join(root, 'tsconfig.json')];
  for (let config = queue.shift(); config !== undefined; config = queue.shift()) {
    if (seen.has(config)) continue;
    seen.add(config);
    const references = (await readTsconfig(config))['references'];
    for (const entry of Array.isArray(references) ? references : []) {
      const path = record(entry)['path'];
      if (typeof path === 'string') queue.push(await configOf(config, path));
    }
  }
  return [...seen];
}

/** `child` is `dir` or inside it, both compared `/`-spelt: tsc prints `C:/repo/…` on Windows. */
const within = (child: string, dir: string): boolean => {
  const at = toPosix(child);
  const base = trimTrailingSlashes(toPosix(dir));
  return at === base || at.startsWith(`${base}/`);
};

/**
 * The ONE graph project that produced this pair: its directory holds the source and its declaration
 * directory (`declarationDir`, else `outDir`, else the source's own) holds the output. Two configs
 * in one directory are told apart by where they emit; a pair two or none could have produced has
 * no owner, and its TS6305 stays tsc's own line.
 */
function ownerOf(
  entry: MissingDeclaration,
  projects: readonly { readonly config: string; readonly emits: string | undefined }[],
): string | undefined {
  const producers = projects.filter(
    ({ config, emits }) =>
      within(entry.source, dirname(config)) && within(entry.output, emits ?? dirname(entry.source)),
  );
  return producers.length === 1 ? producers[0]?.config : undefined;
}

const shown = (root: string, path: string): string => posixRelative(root, path);

/**
 * One `X_TYPECHECK_REFERENCE_INCOMPLETE` per project a TS6305 in `output` traces back to, naming
 * its build info, the first missing output and its source; a source no referenced project holds is
 * left to `X_TYPECHECK_FAILED`. `rerun` is the caller's own ledgered command — the step's
 * `x verify --only typecheck`, the repository's `bun run typecheck`.
 */
export async function incompleteReferenceFindings(
  root: string,
  output: string,
  rerun: 'verify' | 'root',
): Promise<Finding[]> {
  const missing = missingDeclarations(output);
  if (missing.length === 0) return [];
  const effectiveOf = createTsconfigReader(readTsconfig);
  const projects = await Promise.all(
    (await referenceGraph(root)).map(async (config) => {
      const { options } = await effectiveOf(config);
      return { config, emits: options.declarationDir ?? options.outDir };
    }),
  );
  const byProject = new Map<string, MissingDeclaration[]>();
  for (const entry of missing) {
    const owner = ownerOf(entry, projects);
    if (owner === undefined) continue;
    const entries = byProject.get(owner);
    if (entries === undefined) byProject.set(owner, [entry]);
    else entries.push(entry);
  }
  const findings: Finding[] = [];
  for (const [config, entries] of byProject) {
    const [first] = entries;
    if (first === undefined) continue;
    const info = shown(root, buildInfoPath(config, (await effectiveOf(config)).options));
    const more = entries.length > 1 ? ` (and ${entries.length - 1} more)` : '';
    findings.push({
      code: 'X_TYPECHECK_REFERENCE_INCOMPLETE',
      cause: `${shown(root, config)}'s build info ${info} records the declaration output ${shown(root, first.output)} (from ${shown(root, first.source)})${more}, which is missing — tsc -b reported it against the projects that read it (TS6305)`,
      fix:
        rerun === 'verify'
          ? `rm ${quoteArg(info)} && x verify --only typecheck`
          : `rm ${quoteArg(info)} && bun run typecheck`,
      docs: errorDocsUrl('X_TYPECHECK_REFERENCE_INCOMPLETE'),
    });
  }
  return findings;
}
