// Before `tsc -b`: a referenced project whose build info records a declaration output that is
// gone. `tsc -b` trusts the record, never re-emits the file, and reports TS6305 against the
// DOWNSTREAM file that imports it — the project that needs rebuilding is never named (#1408).

// why: Bun ships no path primitives; `dirname`/`join`/`relative`/`resolve` place each config and
// output exactly as tsc does, on the host's separator.
import { dirname, join, relative, resolve } from 'node:path';
import { ERROR_DOCS_URL } from '@ultimat3/core';
import type { Finding } from './output';
import { posixRelative } from './posix-path';
import { quoteArg } from './shell-quote';
import type { EffectiveConfig } from './tsconfig-effective';
import { buildInfoPath, createTsconfigReader, readTsconfig } from './tsconfig-effective';
import { isMember } from './tsconfig-membership';

interface Project {
  readonly config: string;
  /** `"files": []` and no `include`: a solution, which reads nothing it references. */
  readonly solution: boolean;
  readonly references: readonly string[];
  readonly buildInfo: string;
  readonly effective: EffectiveConfig;
}

type Read = (path: string) => Promise<Record<string, unknown>>;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** A build info as JSON, `{}` when absent or unreadable: then there is no record to doubt. */
async function readJson(path: string): Promise<Record<string, unknown>> {
  try {
    return record(await Bun.file(path).json());
  } catch {
    return {};
  }
}

/** A reference's `path` names a directory (its `tsconfig.json`) or the config file itself. */
async function configOf(from: string, path: string): Promise<string> {
  const target = resolve(dirname(from), path);
  return (await Bun.file(target).exists()) && target.endsWith('.json')
    ? target
    : join(target, 'tsconfig.json');
}

async function readProject(
  config: string,
  read: Read,
  effectiveOf: (config: string) => Promise<EffectiveConfig>,
): Promise<Project | undefined> {
  const payload = await read(config);
  if (Object.keys(payload).length === 0) return undefined;
  const references = Array.isArray(payload['references']) ? payload['references'] : [];
  const effective = await effectiveOf(config);
  const { files, include } = effective.membership;
  return {
    config,
    solution: files !== undefined && files.length === 0 && include === undefined,
    references: await Promise.all(
      references.flatMap((entry) => {
        const path = str(record(entry)['path']);
        return path === undefined ? [] : [configOf(config, path)];
      }),
    ),
    buildInfo: buildInfoPath(config, effective.options),
    effective,
  };
}

/** Every project the root's graph reaches, the root first; each config read once per run. */
async function walk(root: string): Promise<readonly Project[]> {
  const reads = new Map<string, Promise<Record<string, unknown>>>();
  const read: Read = (path) => {
    const known = reads.get(path) ?? readTsconfig(path);
    reads.set(path, known);
    return known;
  };
  const effectiveOf = createTsconfigReader(read);
  const seen = new Map<string, Project | undefined>();
  const queue = [join(root, 'tsconfig.json')];
  for (let config = queue.shift(); config !== undefined; config = queue.shift()) {
    if (seen.has(config)) continue;
    const project = await readProject(config, read, effectiveOf);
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

/** One recorded source and the declaration its build info says was emitted for it. */
export interface RecordedOutput {
  readonly source: string;
  readonly output: string;
}

/**
 * The declaration files a build info records, absolute: each root source minus those still pending
 * emit (a rebuild writes those itself), under `declarationDir ?? outDir` mirrored from `rootDir` —
 * else the config's directory, tsc 7's implicit root — or beside the source with neither. `base`
 * is the build info's directory: every path in it is relative to that.
 */
export function declarationOutputs(
  info: unknown,
  base: string,
  configDir: string,
): readonly RecordedOutput[] {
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
  const outDir = str(options['declarationDir']) ?? str(options['outDir']);
  const rootDir = str(options['rootDir']);
  const from = rootDir === undefined ? configDir : resolve(base, rootDir);
  return sources.map((source) => {
    const ext = extensionOf(source) ?? '.ts';
    const stem = source.slice(0, -ext.length);
    const placed = outDir === undefined ? stem : join(resolve(base, outDir), relative(from, stem)); // native-path: a filesystem path, joined and stat'ed, never printed
    return { source, output: `${placed}${DECLARATION_EXT[ext]}` };
  });
}

/**
 * Whether the caller must repair this record. Not when the source is gone, or no longer one of the
 * project's root files by its CURRENT `files`/`include`/`exclude` (the build info's `root` is the
 * last build's list until tsc rebuilds): that declaration is no longer required. Every
 * other missing one is held — `tsc -b` re-emits a declaration only when its text changes, so not
 * for a project that owes errors, rebuilds for another file's edit, or rebuilds for an edit to the
 * very source whose declaration is gone but reads the same (#1413 review, pinned in the test).
 */
async function owed(recorded: RecordedOutput, project: Project): Promise<boolean> {
  const { membership, options } = project.effective;
  if (!isMember(recorded.source, membership, options, dirname(project.config))) return false;
  if (!(await Bun.file(recorded.source).exists())) return false;
  return !(await Bun.file(recorded.output).exists());
}

async function missingOutputs(project: Project): Promise<readonly string[]> {
  if (!(await Bun.file(project.buildInfo).exists())) return [];
  const recorded = declarationOutputs(
    await readJson(project.buildInfo),
    dirname(project.buildInfo),
    dirname(project.config),
  );
  const owing = await Promise.all(recorded.map((entry) => owed(entry, project)));
  return recorded.filter((_, i) => owing[i] === true).map((entry) => entry.output);
}

const shown = (root: string, path: string): string => posixRelative(root, path);

/**
 * One `X_TYPECHECK_REFERENCE_INCOMPLETE` per project whose declarations another project reads and
 * whose build info records one the caller must repair (`owed`). Only a project something other than a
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
    const missing = await missingOutputs(project);
    const info = project.buildInfo;
    const [first] = missing;
    if (first === undefined) continue;
    const more = missing.length > 1 ? ` (and ${missing.length - 1} more)` : '';
    findings.push({
      code: 'X_TYPECHECK_REFERENCE_INCOMPLETE',
      cause: `${shown(root, project.config)}: its build info ${shown(root, info)} records the declaration output ${shown(root, first)}${more}, which is missing`,
      fix:
        rerun === 'verify'
          ? `rm ${quoteArg(shown(root, info))} && x verify --only typecheck`
          : `rm ${quoteArg(shown(root, info))} && bun run typecheck`,
      docs: ERROR_DOCS_URL,
    });
  }
  return findings;
}
