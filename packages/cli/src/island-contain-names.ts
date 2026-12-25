// The names a group's modules import from one Solid package, so the wrapper in front of it
// (`island-contain.ts`) re-exports those and no other.
//
// Bun keeps every name an import of an EXTERNAL module spells, used or not, and a build that leaves
// Solid to a vendor has it external. A wrapper naming every export put all of `@solidjs/web` into
// that vendor: 112,491 B where the islands used ten names (measured As of 2026-12-24, Bun 1.5.0).

import { clauseBindings } from './island-vendor-imports';
import { transformIslandTsx } from './solid-loader';

/** `all`: some module takes the package in a form that names nothing, such as `import * as`. */
export type ImportedNames = ReadonlySet<string> | 'all';

/** A module as the bundler reads it, types and comments gone: JSX's own imports are in it. */
async function compiled(path: string): Promise<string> {
  const source = await Bun.file(path).text();
  const code = path.endsWith('.tsx') ? await transformIslandTsx(source, path) : source;
  const loader = /\.[cm]?tsx?$/.test(path) ? 'ts' : 'jsx';
  return new Bun.Transpiler({ loader }).transformSync(code);
}

/** What `code` names of `pkg`: read off its import and re-export lists, `all` for any other form. */
export function namesIn(code: string, pkg: string): ImportedNames {
  const names = new Set<string>();
  let read = 0;
  const lists = new RegExp(`\\b(?:import|export)\\s*\\{([^}]*)\\}\\s*from\\s*["']${pkg}["']`, 'g');
  for (const [, clause = ''] of code.matchAll(lists)) {
    read += 1;
    for (const [name] of clauseBindings(clause)) names.add(name);
  }
  read += [...code.matchAll(new RegExp(`\\bimport\\s*["']${pkg}["']`, 'g'))].length;
  return read < [...code.matchAll(new RegExp(`["'\`]${pkg}["'\`]`, 'g'))].length ? 'all' : names;
}

/** The names `files` import of `pkg` between them. */
export async function importedNames(files: Iterable<string>, pkg: string): Promise<ImportedNames> {
  const each = await Promise.all([...files].map(async (one) => namesIn(await compiled(one), pkg)));
  return each.includes('all') ? 'all' : new Set(each.flatMap((one) => [...one]));
}
