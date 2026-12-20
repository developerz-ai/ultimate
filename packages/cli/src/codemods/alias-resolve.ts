// Where a non-relative specifier lands through the importing file's own tsconfig: the nearest
// `tsconfig.json` above it, its relative `extends` chain, `paths` by the longest matching pattern,
// then `baseUrl` alone. A chain through a package `extends` is unresolved, as is anything else.

// why: Bun exposes no posix path join/dirname; app paths are posix whatever the host.
import { posix } from 'node:path';
import type { CodemodApp } from './codemod';
import { type Resolved, resolveAt } from './module-specifiers';

/** A config's effective `paths` and `baseUrl`: each inherited on its own, the nearer one winning. */
interface Mapping {
  readonly paths?: { readonly map: Readonly<Record<string, unknown>>; readonly dir: string };
  readonly baseUrl?: string;
  /** Some config in the chain extends a package: its `paths`/`baseUrl` are unknown here. */
  readonly opaque?: true;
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

/**
 * The mapping `config` resolves with, its relative `extends` folded in. `active` is the chain
 * being read: a config on it again is a cycle and adds nothing, while a base two branches share is
 * read in each, so the later branch still carries it.
 */
async function mapping(
  app: CodemodApp,
  config: string,
  active: ReadonlySet<string> = new Set(),
): Promise<Mapping> {
  if (active.has(config)) return {};
  const chain = new Set([...active, config]);
  const json = await readConfig(app, config);
  const options = record(json?.['compilerOptions']);
  const dir = posix.dirname(config);
  const extended = json?.['extends'];
  let folded: Mapping = {};
  for (const entry of typeof extended === 'string'
    ? [extended]
    : Array.isArray(extended)
      ? extended
      : []) {
    if (typeof entry !== 'string') continue;
    // A package `extends` names a config outside the app: its options are not read here, so the
    // chain is opaque and nothing resolved through it can be trusted.
    if (!entry.startsWith('.')) {
      folded = { ...folded, opaque: true };
      continue;
    }
    const parent = await mapping(
      app,
      at(dir, entry.endsWith('.json') ? entry : `${entry}.json`),
      chain,
    );
    folded = { ...folded, ...parent, ...(folded.opaque === true ? { opaque: true } : {}) };
  }
  const map = record(options?.['paths']);
  const baseUrl = options?.['baseUrl'];
  return {
    ...folded,
    ...(map === undefined ? {} : { paths: { map, dir } }),
    ...(typeof baseUrl === 'string' ? { baseUrl: at(dir, baseUrl) } : {}),
  };
}

/** The `tsconfig.json` nearest above `file`, as TypeScript and Bun pick it. */
async function nearestConfig(app: CodemodApp, file: string): Promise<string | undefined> {
  for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
    const config = dir === '.' ? 'tsconfig.json' : `${dir}/tsconfig.json`;
    if (await app.exists(config)) return config;
    if (dir === '.' || dir === '/' || dir === '') return undefined;
  }
}

/**
 * The file `value` names from `file` through its config: `paths` first, then `baseUrl` alone, as
 * TypeScript tries them. Undefined when neither does.
 */
export async function resolveAlias(
  app: CodemodApp,
  file: string,
  value: string,
): Promise<Resolved | undefined> {
  const config = await nearestConfig(app, file);
  const found = config === undefined ? undefined : await mapping(app, config);
  // An unread package base may map or root the specifier elsewhere: unresolved, so the kit stays.
  if (found?.opaque === true) return undefined;
  const mapped = found?.paths === undefined ? undefined : await throughPaths(app, found, value);
  if (mapped !== undefined || found?.baseUrl === undefined) return mapped;
  return resolveAt(app, at(found.baseUrl, value));
}

async function throughPaths(
  app: CodemodApp,
  found: Mapping,
  value: string,
): Promise<Resolved | undefined> {
  if (found.paths === undefined) return undefined;
  const { map } = found.paths;
  // Targets join `baseUrl` wherever in the chain it is set, else the config declaring `paths`.
  const base = found.baseUrl ?? found.paths.dir;
  // TypeScript's pick: an exact key first, else the pattern with the longest prefix.
  let best: { readonly key: string; readonly star: string; readonly rank: number } | undefined;
  for (const key of Object.keys(map)) {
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
  const targets = best === undefined ? [] : map[best.key];
  for (const target of Array.isArray(targets) ? targets : []) {
    if (typeof target !== 'string' || best === undefined) continue;
    // TypeScript allows one `*` in a target (TS5062 refuses more): the match goes around it.
    const [head = '', tail, ...more] = target.split('*');
    if (more.length > 0) continue;
    const path = tail === undefined ? head : `${head}${best.star}${tail}`;
    const resolved = await resolveAt(app, at(base, path));
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}
