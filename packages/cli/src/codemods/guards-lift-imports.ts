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
  const source = await app.read(path);
  if (source === undefined) return undefined;
  try {
    const config: unknown = Bun.JSONC.parse(source);
    return isJsonObject(config) ? config : undefined;
  } catch {
    return undefined;
  }
}

/** Check the union of local aliases, including relative bases, before allowing a deletion. */
export async function guardAliases(app: CodemodApp): Promise<readonly Alias[]> {
  const configs = new Set(
    (await app.glob('**/tsconfig*.json')).filter(
      (path) => !path.split('/').includes('node_modules'),
    ),
  );
  const aliases: Alias[] = [];
  for (const path of configs) {
    const config = await readConfig(app, path);
    if (config === undefined) continue;
    const dir = posix.dirname(path);
    const bases: unknown[] = Array.isArray(config['extends'])
      ? config['extends']
      : [config['extends']];
    for (const base of bases) {
      if (typeof base !== 'string' || !base.startsWith('.')) continue;
      const resolved = posix.normalize(posix.join(dir, base));
      if (resolved.startsWith('../') || resolved.split('/').includes('node_modules')) continue;
      configs.add(resolved.endsWith('.json') ? resolved : `${resolved}.json`);
    }
    const options = config['compilerOptions'];
    if (!isJsonObject(options) || !isJsonObject(options['paths'])) continue;
    const baseUrl = options['baseUrl'];
    const root = posix.resolve(app.root, dir, typeof baseUrl === 'string' ? baseUrl : '.');
    for (const [key, targets] of Object.entries(options['paths'])) {
      if (!Array.isArray(targets)) continue;
      for (const target of targets) {
        if (typeof target === 'string') {
          aliases.push({ key, target: posix.relative(app.root, posix.resolve(root, target)) });
        }
      }
    }
  }
  return aliases;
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
