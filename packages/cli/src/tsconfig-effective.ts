// A project's effective config as the declaration preflight (`typecheck-references.ts`) needs it:
// the four output path options and the `files`/`include`/`exclude` membership, each inherited
// through `extends` and resolved against the config that set it, plus the build info path tsc
// derives from them. One reader per run: a base every package extends is read once.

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

/** Which sources are the project's, as tsc decides it: absolute paths and absolute globs. */
export interface Membership {
  readonly files: readonly string[] | undefined;
  readonly include: readonly string[] | undefined;
  readonly exclude: readonly string[] | undefined;
}

export interface EffectiveConfig {
  readonly options: OutputOptions;
  readonly membership: Membership;
}

const PATH_OPTIONS = ['outDir', 'rootDir', 'declarationDir', 'tsBuildInfoFile'] as const;
const LISTS = ['files', 'include', 'exclude'] as const;

/** TS 5.5's placeholder: the project's directory wherever in the chain it is written. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: tsc's literal placeholder text, not a template
const CONFIG_DIR = '${configDir}';

/**
 * A path as written, resolved against the config that wrote it — or still holding `${configDir}`,
 * which only the extending PROJECT can answer. Kept unresolved so one memoised base serves all.
 */
type Written =
  | { readonly kind: 'absolute'; readonly at: string }
  | { readonly kind: 'config-dir'; readonly configDir: string };

interface Layer {
  readonly options: Readonly<Partial<Record<(typeof PATH_OPTIONS)[number], Written>>>;
  readonly lists: Readonly<Partial<Record<(typeof LISTS)[number], readonly Written[]>>>;
}

const EMPTY: Layer = { options: {}, lists: {} };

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

const written = (value: string, dir: string): Written =>
  value.startsWith(CONFIG_DIR)
    ? { kind: 'config-dir', configDir: value.slice(CONFIG_DIR.length) }
    : { kind: 'absolute', at: resolve(dir, value) };

const placed = (value: Written, projectDir: string): string =>
  value.kind === 'absolute' ? value.at : join(projectDir, value.configDir);

function ownLayer(payload: Record<string, unknown>, dir: string): Layer {
  const compilerOptions = record(payload['compilerOptions']);
  const options: Partial<Record<(typeof PATH_OPTIONS)[number], Written>> = {};
  for (const key of PATH_OPTIONS) {
    const value = compilerOptions[key];
    if (typeof value === 'string') options[key] = written(value, dir);
  }
  const lists: Partial<Record<(typeof LISTS)[number], readonly Written[]>> = {};
  for (const key of LISTS) {
    const value = payload[key];
    if (Array.isArray(value)) {
      lists[key] = value.flatMap((entry) =>
        typeof entry === 'string' ? [written(entry, dir)] : [],
      );
    }
  }
  return { options, lists };
}

/**
 * One run's reader. Each config is read and folded once, keyed by its absolute path, so a base
 * every package extends costs one read however many paths reach it. A config already on the
 * ACTIVE traversal path is a cycle (tsc refuses it) and contributes nothing; one reached twice
 * through a diamond is no cycle, and is answered from the memo.
 */
export function createTsconfigReader(read: (path: string) => Promise<Record<string, unknown>>) {
  const memo = new Map<string, Promise<Layer>>();

  async function fold(config: string, active: ReadonlySet<string>): Promise<Layer> {
    const payload = await read(config);
    const dir = dirname(config);
    const parents =
      typeof payload['extends'] === 'string' ? [payload['extends']] : payload['extends'];
    const path = new Set([...active, config]);
    let merged: Layer = EMPTY;
    for (const spec of Array.isArray(parents) ? parents : []) {
      if (typeof spec !== 'string') continue;
      const parent = await extendedConfig(spec, dir);
      if (parent === undefined || path.has(parent)) continue;
      const layer = await layerOf(parent, path);
      merged = {
        options: { ...merged.options, ...layer.options },
        lists: { ...merged.lists, ...layer.lists },
      };
    }
    const own = ownLayer(payload, dir);
    return {
      options: { ...merged.options, ...own.options },
      lists: { ...merged.lists, ...own.lists },
    };
  }

  function layerOf(config: string, active: ReadonlySet<string>): Promise<Layer> {
    const known = memo.get(config);
    if (known !== undefined) return known;
    const folded = fold(config, active);
    memo.set(config, folded);
    return folded;
  }

  /** `config`'s effective options and membership, every `extends` applied, its own last. */
  return async (config: string): Promise<EffectiveConfig> => {
    const layer = await layerOf(config, new Set());
    const projectDir = dirname(config);
    const options: Record<string, string> = {};
    for (const [key, value] of Object.entries(layer.options)) {
      if (value !== undefined) options[key] = placed(value, projectDir);
    }
    const list = (key: (typeof LISTS)[number]): readonly string[] | undefined =>
      layer.lists[key]?.map((value) => placed(value, projectDir));
    return {
      options,
      membership: { files: list('files'), include: list('include'), exclude: list('exclude') },
    };
  };
}

/**
 * Where tsc writes `config`'s build info: `tsBuildInfoFile`; else under `outDir`, mirrored from
 * an explicit `rootDir` (`rootDir: ".."` puts `a/tsconfig.json`'s at `a/dist/a/`) or by the
 * config's own name without one; else beside the config.
 */
export function buildInfoPath(config: string, options: OutputOptions): string {
  if (options.tsBuildInfoFile !== undefined) return options.tsBuildInfoFile;
  const stem = join(dirname(config), basename(config, '.json'));
  if (options.outDir === undefined) return `${stem}.tsbuildinfo`;
  const placedAt =
    options.rootDir === undefined
      ? join(options.outDir, basename(stem))
      : resolve(options.outDir, relative(options.rootDir, stem)); // native-path: a filesystem path, resolved and stat'ed; printed only through posixRelative
  return `${placedAt}.tsbuildinfo`;
}
