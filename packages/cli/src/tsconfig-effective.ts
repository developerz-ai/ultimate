// A project's effective output options — its own `compilerOptions` over each config it `extends` —
// and the build info path tsc derives from them. Only the four path options the declaration
// preflight (`typecheck-references.ts`) needs, each resolved against the config that set it.

// why: Bun ships no path primitives; `basename`/`dirname`/`join`/`relative`/`resolve` derive the
// build info path exactly as tsc's `getTsBuildInfoEmitOutputFilePath` does, on the host's separator.
import { basename, dirname, join, relative, resolve } from 'node:path';

/** The options this reader resolves, absolute. `undefined` is "not set anywhere in the chain". */
export interface OutputOptions {
  readonly outDir?: string;
  readonly rootDir?: string;
  readonly declarationDir?: string;
  readonly tsBuildInfoFile?: string;
}

const PATH_OPTIONS = ['outDir', 'rootDir', 'declarationDir', 'tsBuildInfoFile'] as const;

/** TS 5.5's placeholder: the project's directory wherever in the chain it is written. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: tsc's literal placeholder text, not a template
const CONFIG_DIR = '${configDir}';

/** `extends` past this depth is a cycle tsc itself refuses; this reader just stops. */
const MAX_DEPTH = 16;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** A tsconfig as JSONC, or `{}` when it is absent or will not parse: then it is tsc's to report. */
export async function readTsconfig(path: string): Promise<Record<string, unknown>> {
  const file = Bun.file(path);
  if (!(await file.exists())) return {};
  try {
    return record(Bun.JSONC.parse(await file.text()));
  } catch {
    return {};
  }
}

/** A relative or absolute `extends` names a file (`.json` optional); a bare one, a package's. */
async function extendedConfig(spec: string, dir: string): Promise<string | undefined> {
  if (spec.startsWith('.') || spec.startsWith('/')) {
    const path = resolve(dir, spec);
    return path.endsWith('.json') || (await Bun.file(path).exists()) ? path : `${path}.json`;
  }
  for (const candidate of [spec, `${spec}/tsconfig.json`]) {
    try {
      return Bun.resolveSync(candidate, dir);
    } catch {
      // The next spelling; a package none of them resolves is one tsc reports, not this reader.
    }
  }
  return undefined;
}

async function chain(config: string, projectDir: string, depth: number): Promise<OutputOptions> {
  if (depth > MAX_DEPTH) return {};
  const payload = await readTsconfig(config);
  const dir = dirname(config);
  const parents =
    typeof payload['extends'] === 'string' ? [payload['extends']] : payload['extends'];
  let merged: OutputOptions = {};
  for (const spec of Array.isArray(parents) ? parents : []) {
    if (typeof spec !== 'string') continue;
    const parent = await extendedConfig(spec, dir);
    if (parent !== undefined)
      merged = { ...merged, ...(await chain(parent, projectDir, depth + 1)) };
  }
  const options = record(payload['compilerOptions']);
  const own: Record<string, string> = {};
  for (const key of PATH_OPTIONS) {
    const value = options[key];
    if (typeof value !== 'string') continue;
    own[key] = value.startsWith(CONFIG_DIR)
      ? join(projectDir, value.slice(CONFIG_DIR.length))
      : resolve(dir, value);
  }
  return { ...merged, ...own };
}

/** `config`'s effective path options, every `extends` applied in order, the config's own last. */
export const outputOptions = (config: string): Promise<OutputOptions> =>
  chain(config, dirname(config), 0);

/**
 * Where tsc writes `config`'s build info: `tsBuildInfoFile`; else under `outDir`, mirrored from
 * an explicit `rootDir` (`rootDir: ".."` puts `a/tsconfig.json`'s at `a/dist/a/`) or by the
 * config's own name without one; else beside the config.
 */
export function buildInfoPath(config: string, options: OutputOptions): string {
  if (options.tsBuildInfoFile !== undefined) return options.tsBuildInfoFile;
  const stem = join(dirname(config), basename(config, '.json'));
  if (options.outDir === undefined) return `${stem}.tsbuildinfo`;
  const placed =
    options.rootDir === undefined
      ? join(options.outDir, basename(stem))
      : resolve(options.outDir, relative(options.rootDir, stem)); // native-path: a filesystem path, resolved and stat'ed; printed only through posixRelative
  return `${placed}.tsbuildinfo`;
}
