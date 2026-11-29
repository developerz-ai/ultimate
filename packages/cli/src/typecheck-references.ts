// After `tsc -b`: each TS6305 read back as the project that needs rebuilding (#1408). tsc trusts
// a build info whose declaration output is gone and blames every importer instead; its own line
// names the output and source, so this maps the source to its project and build info rather than
// predicting what tsc will do.

// why: Bun ships no path primitives; `dirname`/`join`/`resolve`/`sep` place each config and test
// which project directory holds a source, on the host's separator.
import { dirname, join, resolve, sep } from 'node:path';
import { ERROR_DOCS_URL } from '@ultimat3/core';
import type { Finding } from './output';
import { posixRelative } from './posix-path';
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
async function graph(root: string): Promise<readonly string[]> {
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

/** The graph project whose directory holds `source` most closely: its nearest tsconfig. */
function ownerOf(source: string, configs: readonly string[]): string | undefined {
  const holding = configs.filter((config) => source.startsWith(`${dirname(config)}${sep}`));
  return holding.sort((a, b) => dirname(b).length - dirname(a).length)[0];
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
  const configs = await graph(root);
  const byProject = new Map<string, MissingDeclaration[]>();
  for (const entry of missing) {
    const owner = ownerOf(entry.source, configs);
    if (owner !== undefined) byProject.set(owner, [...(byProject.get(owner) ?? []), entry]);
  }
  const effectiveOf = createTsconfigReader(readTsconfig);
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
      docs: ERROR_DOCS_URL,
    });
  }
  return findings;
}
