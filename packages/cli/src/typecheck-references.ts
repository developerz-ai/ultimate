// Before `tsc -b`: a referenced project its build info calls up to date while a declaration it
// promised is gone. `tsc -b` trusts the build info, skips the project, and reports TS6305 against
// the DOWNSTREAM file that imports the missing output — the project that needs rebuilding is never
// named (#1408). Read here, by the same build info tsc trusts, and reported as the rebuild it is.

// why: Bun ships no path primitives; `dirname`/`join`/`relative`/`resolve` place each config, build
// info and output exactly as tsc does, on the host's separator.
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { ERROR_DOCS_URL } from '@ultimat3/core';
import type { Finding } from './output';
import { posixRelative } from './posix-path';
import { quoteArg } from './shell-quote';

interface Project {
  readonly config: string;
  /** `"files": []` and no `include`: a solution, which reads nothing it references. */
  readonly solution: boolean;
  readonly references: readonly string[];
  readonly buildInfoCandidates: readonly string[];
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

async function readJsonc(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  try {
    return Bun.JSONC.parse(await file.text());
  } catch {
    // An unparseable config or build info is tsc's to report, with its own message.
    return undefined;
  }
}

/** A reference's `path` names a directory (its `tsconfig.json`) or the config file itself. */
async function configOf(from: string, path: string): Promise<string> {
  const target = resolve(dirname(from), path);
  return (await Bun.file(target).exists()) && target.endsWith('.json')
    ? target
    : join(target, 'tsconfig.json');
}

async function readProject(config: string): Promise<Project | undefined> {
  const payload = record(await readJsonc(config));
  if (Object.keys(payload).length === 0) return undefined;
  const dir = dirname(config);
  const options = record(payload['compilerOptions']);
  const name = `${basename(config, '.json')}.tsbuildinfo`;
  const explicit = str(options['tsBuildInfoFile']);
  const outDir = str(options['outDir']);
  // Only this config's own options: one `extends` deep would need tsc's whole resolver. A build
  // info none of these finds is one this check stays silent on, never one it guesses at.
  const buildInfoCandidates =
    explicit === undefined
      ? [join(dir, name), ...(outDir === undefined ? [] : [join(dir, outDir, name)])]
      : [resolve(dir, explicit)];
  const files = payload['files'];
  const references = Array.isArray(payload['references']) ? payload['references'] : [];
  return {
    config,
    solution: Array.isArray(files) && files.length === 0 && payload['include'] === undefined,
    references: await Promise.all(
      references.flatMap((entry) => {
        const path = str(record(entry)['path']);
        return path === undefined ? [] : [configOf(config, path)];
      }),
    ),
    buildInfoCandidates,
  };
}

/** Every project the root's graph reaches, the root first. */
async function walk(root: string): Promise<readonly Project[]> {
  const seen = new Map<string, Project | undefined>();
  const queue = [join(root, 'tsconfig.json')];
  for (let config = queue.shift(); config !== undefined; config = queue.shift()) {
    if (seen.has(config)) continue;
    const project = await readProject(config);
    seen.set(config, project);
    if (project !== undefined) queue.push(...project.references);
  }
  return [...seen.values()].filter((project): project is Project => project !== undefined);
}

/** A build info's ids are 1-based; `root` holds single ids and inclusive `[first, last]` ranges. */
function ids(entries: unknown): readonly number[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: unknown) => {
    if (typeof entry === 'number') return [entry];
    if (!Array.isArray(entry) || typeof entry[0] !== 'number') return [];
    const [first, last] = entry as [number, unknown];
    if (typeof last !== 'number' || last < first) return [first];
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
  });
}

const DECLARATION_EXT: Readonly<Record<string, string>> = {
  '.ts': '.d.ts',
  '.tsx': '.d.ts',
  '.mts': '.d.mts',
  '.cts': '.d.cts',
  '.js': '.d.ts',
  '.jsx': '.d.ts',
  '.mjs': '.d.mts',
  '.cjs': '.d.cts',
};

const extensionOf = (file: string): string | undefined =>
  /\.d\.[cm]?ts$/.test(file)
    ? undefined
    : Object.keys(DECLARATION_EXT).find((e) => file.endsWith(e));

function commonDir(files: readonly string[]): string {
  const parts = files.map((file) => dirname(file).split(sep));
  const first = parts[0] ?? [];
  let length = first.length;
  for (const other of parts) {
    let i = 0;
    while (i < length && other[i] === first[i]) i += 1;
    length = i;
  }
  return first.slice(0, length).join(sep) || sep;
}

/**
 * The declaration files a build info promised, absolute: each root source minus those still
 * pending emit (a rebuild writes those itself), under `declarationDir ?? outDir` mirrored from
 * `rootDir` (else the sources' common directory), or beside the source with neither. `base` is
 * the build info's directory — every path in it is relative to that.
 */
export function declarationOutputs(info: unknown, base: string): readonly string[] {
  const payload = record(info);
  const names = Array.isArray(payload['fileNames']) ? payload['fileNames'] : [];
  const options = record(payload['options']);
  const pending = new Set(ids(payload['affectedFilesPendingEmit']));
  const sources = ids(payload['root']).flatMap((id) => {
    const name = str(names[id - 1]);
    return name === undefined || pending.has(id) || extensionOf(name) === undefined
      ? []
      : [resolve(base, name)];
  });
  if (sources.length === 0) return [];
  const outDir = str(options['declarationDir']) ?? str(options['outDir']);
  const rootDir = str(options['rootDir']);
  const from = rootDir === undefined ? commonDir(sources) : resolve(base, rootDir);
  return sources.map((source) => {
    const ext = extensionOf(source) ?? '.ts';
    const stem = source.slice(0, -ext.length);
    const placed = outDir === undefined ? stem : join(resolve(base, outDir), relative(from, stem)); // native-path: a filesystem path, joined and stat'ed, never printed
    return `${placed}${DECLARATION_EXT[ext]}`;
  });
}

/**
 * Even a build info that still owes errors is held to its outputs: `tsc -b` re-checks such a
 * project to report them, and still never re-emits a declaration that went missing.
 */
async function missingOutputs(project: Project): Promise<{ info: string; missing: string[] }> {
  for (const path of project.buildInfoCandidates) {
    const info = record(await readJsonc(path));
    if (Object.keys(info).length === 0) continue;
    const outputs = declarationOutputs(info, dirname(path));
    const present = await Promise.all(outputs.map((output) => Bun.file(output).exists()));
    return { info: path, missing: outputs.filter((_, i) => present[i] === false) };
  }
  return { info: '', missing: [] };
}

const shown = (root: string, path: string): string => posixRelative(root, path);

/**
 * One `X_TYPECHECK_REFERENCE_INCOMPLETE` per project whose declarations another project reads and
 * whose build info is present while one of them is not. Only a project something other than a
 * solution references is held to its outputs: nothing reads the rest. `rerun` is the caller's own
 * ledgered command — the step's `x verify --only typecheck`, the repository's `bun run typecheck`.
 */
export async function incompleteReferenceFindings(
  root: string,
  rerun: 'verify' | 'root',
): Promise<Finding[]> {
  const projects = await walk(root);
  const read = new Set(projects.filter((p) => !p.solution).flatMap((p) => p.references));
  const findings: Finding[] = [];
  for (const project of projects.filter((p) => read.has(p.config))) {
    const { info, missing } = await missingOutputs(project);
    const [first] = missing;
    if (first === undefined) continue;
    const more = missing.length > 1 ? ` (and ${missing.length - 1} more)` : '';
    findings.push({
      code: 'X_TYPECHECK_REFERENCE_INCOMPLETE',
      cause: `${shown(root, project.config)} is up to date by ${shown(root, info)}, but its declaration output ${shown(root, first)}${more} is missing: tsc -b would skip the project and report its importers instead`,
      fix:
        rerun === 'verify'
          ? `rm ${quoteArg(shown(root, info))} && x verify --only typecheck`
          : `rm ${quoteArg(shown(root, info))} && bun run typecheck`,
      docs: ERROR_DOCS_URL,
    });
  }
  return findings;
}
