// Guard deletion must account for TypeScript aliases as well as paths relative to an importer.

// why: Bun exposes no path normalizer for app-relative tsconfig and importer paths.
import { posix } from 'node:path';
import { isJsonObject, maskLiterals } from '@ultimat3/core';
import { scanAllImports } from '../import-scan';
import type { CodemodApp } from './codemod';

type Alias = { readonly key: string; readonly target: string };
const modulePath = (path: string): string =>
  posix.normalize(path).replace(/\.(?:[cm]?[jt]sx?)$/, '');

async function readConfig(app: CodemodApp, path: string) {
  try {
    const source = await app.read(path);
    if (source === undefined) return undefined;
    const config: unknown = Bun.JSONC.parse(source);
    return isJsonObject(config) ? config : undefined;
  } catch {
    return undefined;
  }
}

type Config = NonNullable<Awaited<ReturnType<typeof readConfig>>>;

interface ConfigEntry {
  readonly config: Config;
  readonly bases: readonly string[];
}

async function resolveBase(app: CodemodApp, path: string, base: unknown) {
  if (typeof base !== 'string' || !base.startsWith('.')) return undefined;
  const exact = posix.join(posix.dirname(path), base);
  if (exact === '..' || exact.startsWith('../') || exact.split('/').includes('node_modules')) {
    return undefined;
  }
  for (const candidate of [exact, `${exact}.json`, posix.join(exact, 'tsconfig.json')]) {
    const config = await readConfig(app, candidate);
    if (config !== undefined) return { path: candidate, config };
  }
  return undefined;
}

function compilerOption(
  path: string,
  configs: ReadonlyMap<string, ConfigEntry>,
  key: 'baseUrl' | 'paths',
  visited = new Set<string>(),
): { readonly path: string; readonly value: unknown } | undefined {
  const entry = configs.get(path);
  if (entry === undefined || visited.has(path)) return undefined;
  const options = entry.config['compilerOptions'];
  const own = isJsonObject(options) ? options[key] : undefined;
  if (own !== undefined) return { path, value: own };
  visited.add(path);
  for (const base of [...entry.bases].reverse()) {
    const inherited = compilerOption(base, configs, key, visited);
    if (inherited !== undefined) return inherited;
  }
  return undefined;
}

export interface GuardScript {
  readonly path: string;
  readonly name: string;
  readonly command: string;
}

/** Package scripts can name both the compiler project and the guard without a JS import. */
export async function guardScripts(app: CodemodApp): Promise<readonly GuardScript[]> {
  const scripts: GuardScript[] = [];
  for (const path of await app.glob('**/package.json')) {
    if (path.split('/').includes('node_modules')) continue;
    const manifest = await readConfig(app, path);
    const commands = manifest?.['scripts'];
    if (!isJsonObject(commands)) continue;
    for (const [name, command] of Object.entries(commands)) {
      if (typeof command === 'string') scripts.push({ path, name, command });
    }
  }
  return scripts;
}

const TSC_CALL = /(?:^|[;&|\s])(?:[^\s;&|]*\/)?tsc(?=\s)([^;&|\r\n]*)/g;
const PROJECT_FLAG =
  /(?:^|\s)(?:-p|--project|-b|--build)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;
const CONFIG_ARGUMENT = /(?:"([^"]+\.jsonc?)"|'([^']+\.jsonc?)'|([^\s"';&|]+\.jsonc?))(?=\s|$)/g;

function projectsIn(command: string): readonly string[] {
  const projects = new Set<string>();
  for (const call of command.matchAll(TSC_CALL)) {
    for (const pattern of [PROJECT_FLAG, CONFIG_ARGUMENT]) {
      for (const match of (call[1] ?? '').matchAll(pattern)) {
        const file = match[1] ?? match[2] ?? match[3];
        if (file !== undefined && !file.startsWith('-')) projects.add(file);
      }
    }
  }
  return [...projects];
}

export const scriptsReferencingGuard = (
  scripts: readonly GuardScript[],
  name: string,
): readonly string[] =>
  scripts
    .filter(({ command }) => command.includes(name))
    .map(({ path, name: script }) => `${path} scripts.${script}`);

interface GuardAliases {
  readonly aliases: readonly Alias[];
  readonly uncertain: readonly string[];
}

/** Check the union of local aliases, including their effective bases, before a deletion. */
export async function guardAliases(
  app: CodemodApp,
  scripts: readonly GuardScript[],
): Promise<GuardAliases> {
  const paths = new Set(
    (await app.glob('**/tsconfig*.{json,jsonc}')).filter(
      (path) => !path.split('/').includes('node_modules'),
    ),
  );
  const configs = new Map<string, ConfigEntry>();
  const inherited = new Map<string, Config>();
  const uncertain = new Set<string>();
  for (const { path, name, command } of scripts) {
    for (const project of projectsIn(command)) {
      const base = project.startsWith('.') ? project : `./${project}`;
      const selected = await resolveBase(app, path, base);
      if (selected === undefined) {
        uncertain.add(`${path} scripts.${name}`);
        continue;
      }
      inherited.set(selected.path, selected.config);
      paths.add(selected.path);
    }
  }
  for (const path of paths) {
    const config = inherited.get(path) ?? (await readConfig(app, path));
    if (config === undefined) {
      uncertain.add(path);
      continue;
    }
    const value = config['extends'];
    const extendsList: readonly unknown[] = Array.isArray(value)
      ? value
      : value === undefined
        ? []
        : [value];
    const bases: string[] = [];
    for (const base of extendsList) {
      const match = await resolveBase(app, path, base);
      if (match === undefined) {
        uncertain.add(path);
        continue;
      }
      bases.push(match.path);
      inherited.set(match.path, match.config);
      paths.add(match.path);
    }
    configs.set(path, { config, bases });
  }
  const aliases: Alias[] = [];
  for (const path of configs.keys()) {
    const mapping = compilerOption(path, configs, 'paths');
    if (mapping === undefined || !isJsonObject(mapping.value)) continue;
    const base = compilerOption(path, configs, 'baseUrl');
    const root =
      base === undefined || typeof base.value !== 'string'
        ? posix.resolve(app.root, posix.dirname(mapping.path))
        : posix.resolve(app.root, posix.dirname(base.path), base.value);
    for (const [key, targets] of Object.entries(mapping.value)) {
      if (!Array.isArray(targets)) continue;
      for (const target of targets) {
        if (typeof target === 'string') {
          aliases.push({ key, target: posix.relative(app.root, posix.resolve(root, target)) });
        }
      }
    }
  }
  return { aliases, uncertain: [...uncertain].sort() };
}

function applyAlias(alias: Alias, specifier: string): string | undefined {
  const star = alias.key.indexOf('*');
  if (star === -1) return alias.key === specifier ? alias.target : undefined;
  const head = alias.key.slice(0, star);
  const tail = alias.key.slice(star + 1);
  if (!specifier.startsWith(head) || !specifier.endsWith(tail)) return undefined;
  if (head.length + tail.length > specifier.length) return undefined;
  const matched = specifier.slice(head.length, specifier.length - tail.length);
  return alias.target.replaceAll('*', () => matched);
}

/** A guard under an unrecognized alias is retained when its reference still names the module. */
export function referencesGuard(
  path: string,
  source: string,
  target: string,
  aliases: readonly Alias[],
): boolean {
  const guard = posix.basename(target);
  const namesGuard = (resolved: string): boolean => {
    const name = modulePath(resolved);
    return name === target || name === `${target}.test`;
  };
  try {
    return scanAllImports({ path, source }, maskLiterals(source)).some((specifier) => {
      if (specifier.startsWith('.')) return namesGuard(posix.join(posix.dirname(path), specifier));
      // Package imports can select paths by runtime condition in any enclosing package scope.
      // Keep the copy when that indirection prevents proving that it is unused.
      if (specifier.startsWith('#')) return true;
      const leaf = posix.basename(modulePath(specifier));
      if (leaf === guard || leaf === `${guard}.test`) return true;
      return aliases.some((alias) => {
        const resolved = applyAlias(alias, specifier);
        return resolved !== undefined && namesGuard(resolved);
      });
    });
  } catch {
    return source.includes(guard);
  }
}
