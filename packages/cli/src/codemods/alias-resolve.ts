// Where a non-relative specifier lands through the importing file's own tsconfig `paths`: the
// nearest `tsconfig.json` above it, its relative `extends` chain (TypeScript replaces `paths`
// wholesale), `baseUrl`, the longest matching pattern. Anything else is unresolved, never guessed.

// why: Bun exposes no posix path join/dirname; app paths are posix whatever the host.
import { posix } from 'node:path';
import type { CodemodApp } from './codemod';
import { type Resolved, resolveAt } from './module-specifiers';

interface Mapping {
  readonly paths: Readonly<Record<string, unknown>>;
  /** The directory a target is joined to: `baseUrl`, else the config that declared `paths`. */
  readonly base: string;
}

const record = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

const at = (dir: string, path: string): string => posix.normalize(posix.join(dir, path));

async function readConfig(app: CodemodApp, path: string) {
  const text = await app.read(path);
  try {
    return text === undefined ? undefined : record(Bun.JSONC.parse(text));
  } catch {
    return undefined;
  }
}

/** The mapping `config` resolves with; undefined when none, or its chain leaves this app. */
async function mapping(app: CodemodApp, config: string, seen = new Set<string>()) {
  if (seen.has(config)) return undefined;
  seen.add(config);
  const json = await readConfig(app, config);
  const options = record(json?.['compilerOptions']);
  const dir = posix.dirname(config);
  const baseUrl =
    typeof options?.['baseUrl'] === 'string' ? at(dir, options['baseUrl']) : undefined;
  const paths = record(options?.['paths']);
  if (paths !== undefined) return { paths, base: baseUrl ?? dir } satisfies Mapping;
  const extended = json?.['extends'];
  let inherited: Mapping | undefined;
  for (const entry of typeof extended === 'string'
    ? [extended]
    : Array.isArray(extended)
      ? extended
      : []) {
    // A package `extends` names a config outside the app: its paths are not read here.
    if (typeof entry !== 'string' || !entry.startsWith('.')) continue;
    const parent = at(dir, entry.endsWith('.json') ? entry : `${entry}.json`);
    const found = await mapping(app, parent, seen);
    if (found !== undefined) inherited = found;
  }
  return inherited === undefined || baseUrl === undefined
    ? inherited
    : { ...inherited, base: baseUrl };
}

/** The `tsconfig.json` nearest above `file`, as TypeScript and Bun pick it. */
async function nearestConfig(app: CodemodApp, file: string): Promise<string | undefined> {
  for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
    const config = dir === '.' ? 'tsconfig.json' : `${dir}/tsconfig.json`;
    if (await app.exists(config)) return config;
    if (dir === '.' || dir === '/' || dir === '') return undefined;
  }
}

/** The file `value` names from `file` through its config's `paths`; undefined when none does. */
export async function resolveAlias(
  app: CodemodApp,
  file: string,
  value: string,
): Promise<Resolved | undefined> {
  const config = await nearestConfig(app, file);
  const found = config === undefined ? undefined : await mapping(app, config);
  if (found === undefined) return undefined;
  // TypeScript's pick: an exact key first, else the pattern with the longest prefix.
  let best: { readonly key: string; readonly star: string; readonly rank: number } | undefined;
  for (const key of Object.keys(found.paths)) {
    const [prefix = '', suffix = '', ...more] = key.split('*');
    if (more.length > 0) continue;
    const star = !key.includes('*')
      ? key === value
        ? ''
        : undefined
      : value.startsWith(prefix) && value.endsWith(suffix) && value.length >= key.length - 1
        ? value.slice(prefix.length, value.length - suffix.length)
        : undefined;
    const rank = key.includes('*') ? prefix.length : Number.POSITIVE_INFINITY;
    if (star !== undefined && (best === undefined || rank > best.rank)) best = { key, star, rank };
  }
  const targets = best === undefined ? [] : found.paths[best.key];
  for (const target of Array.isArray(targets) ? targets : []) {
    if (typeof target !== 'string' || best === undefined) continue;
    const resolved = await resolveAt(app, at(found.base, target.replace('*', best.star)));
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}
