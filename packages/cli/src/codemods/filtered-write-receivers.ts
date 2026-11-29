// Which names in an app file are Ultimate table-handle roots — a `database(…)` result from
// `@ultimat3/entity`, declared in the file or imported from the exact module that exports one (a
// package's entry or a relative file, re-exports followed). The `filtered-write-chain` codemod
// rewrites a call only on such a root; a name this cannot resolve is reported, never guessed.

// why: Bun ships no path normaliser; a relative import is resolved against the importing file.
import { posix } from 'node:path';
import { maskLiterals, stripComments } from '@ultimat3/core';
import type { CodemodApp } from './codemod';

const ENTITY = '@ultimat3/entity';
/** Re-export hops followed before giving up: a cycle or a long chain is reported, not walked. */
const MAX_HOPS = 8;

interface Binding {
  readonly imported: string;
  readonly local: string;
}

const NAMED_IMPORT = /\bimport\s+(type\s+)?\{([^}]*)\}\s*from\s*(['"])([^'"\n]+)\3/g;
const NAMED_EXPORT = /\bexport\s+(type\s+)?\{([^}]*)\}(?:\s*from\s*(['"])([^'"\n]+)\3)?/g;
const STAR_EXPORT = /\bexport\s*\*\s*from\s*(['"])([^'"\n]+)\1/g;
const BINDING = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/;

/** `a, b as c, type d` → value bindings only: a type-only one is no handle. */
function bindings(list: string): readonly Binding[] {
  const found: Binding[] = [];
  for (const part of list.split(',')) {
    const binding = BINDING.exec(part.trim());
    if (binding === null) continue;
    const imported = binding[1] as string;
    found.push({ imported, local: binding[2] ?? imported });
  }
  return found;
}

/** Every value name a file imports by `import { … } from '…'`, with the specifier. */
function namedImports(source: string): readonly (Binding & { readonly from: string })[] {
  return [...stripComments(source).matchAll(NAMED_IMPORT)].flatMap((match) =>
    match[1] === undefined
      ? bindings(match[2] ?? '').map((binding) => ({ ...binding, from: match[4] as string }))
      : [],
  );
}

/** `[export] const NAME[: T] = CALLEE(` at the start of a statement, read from masked text. */
const declaredBy = (callee: string, exported: boolean): RegExp =>
  new RegExp(
    `(?:^|[;{}\\n])\\s*${exported ? 'export\\s+' : '(?:export\\s+)?'}(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;]*)?=\\s*${callee.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?:<[^(;]*>)?\\(`,
    'g',
  );

/** Each name a file binds to a `database(…)` call, at the offset of the name. */
function databaseDeclarations(
  source: string,
  exported: boolean,
): readonly { readonly name: string; readonly at: number }[] {
  const callees = namedImports(source)
    .filter((binding) => binding.from === ENTITY && binding.imported === 'database')
    .map((binding) => binding.local);
  const masked = maskLiterals(source);
  return callees.flatMap((callee) =>
    [...masked.matchAll(declaredBy(callee, exported))].map((match) => {
      const name = match[1] as string;
      return { name, at: match.index + match[0].lastIndexOf(name, match[0].indexOf('=')) };
    }),
  );
}

interface Workspace {
  readonly dir: string;
  readonly exports: unknown;
  readonly main: unknown;
}

/** What one app run knows: its source files and each workspace package by name. */
export interface HandleIndex {
  readonly app: CodemodApp;
  readonly files: ReadonlySet<string>;
  readonly packages: ReadonlyMap<string, Workspace>;
}

/** Built once per run from the files the codemod already globbed. */
export async function handleIndex(app: CodemodApp, paths: readonly string[]): Promise<HandleIndex> {
  const packages = new Map<string, Workspace>();
  for (const manifest of await app.glob('{apps,packages}/*/package.json')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse((await app.read(manifest)) ?? '');
    } catch {
      continue;
    }
    const name = Reflect.get(Object(parsed), 'name');
    if (typeof name !== 'string') continue;
    packages.set(name, {
      dir: manifest.slice(0, -'/package.json'.length),
      exports: Reflect.get(Object(parsed), 'exports'),
      main: Reflect.get(Object(parsed), 'main'),
    });
  }
  return { app, files: new Set(paths), packages };
}

/** The app file a path names, the way Bun resolves it: as written, then `.ts`/`.tsx`, then index. */
function probe(index: HandleIndex, path: string): string | undefined {
  const base = posix.normalize(path).replace(/\.js$/, '');
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find(
    (candidate) => index.files.has(candidate),
  );
}

/** The target of one `exports` entry: a string, or the condition Bun would pick. */
function exportTarget(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry;
  for (const condition of ['bun', 'import', 'default']) {
    const target = Reflect.get(Object(entry), condition);
    if (typeof target === 'string') return target;
  }
  return undefined;
}

/** The exact app file `from` names, imported from `path`; `undefined` outside the app's sources. */
function resolveModule(index: HandleIndex, path: string, from: string): string | undefined {
  if (from.startsWith('.')) return probe(index, posix.join(posix.dirname(path), from));
  for (const [name, workspace] of index.packages) {
    if (from !== name && !from.startsWith(`${name}/`)) continue;
    const sub = from === name ? '.' : `.${from.slice(name.length)}`;
    const { exports, main } = workspace;
    let target: string | undefined;
    if (exports === undefined)
      target = sub !== '.' ? sub : typeof main === 'string' ? main : 'index.ts';
    else if (typeof exports === 'string') target = sub === '.' ? exports : undefined;
    else target = exportTarget(Reflect.get(Object(exports), sub));
    return target === undefined ? undefined : probe(index, posix.join(workspace.dir, target));
  }
  return undefined;
}

/** Whether the file at `path` exports `name` as a `database(…)` handle, through re-exports. */
async function exportsHandle(
  index: HandleIndex,
  path: string,
  name: string,
  hops = 0,
): Promise<boolean> {
  const source = hops > MAX_HOPS ? undefined : await index.app.read(path);
  if (source === undefined) return false;
  if (databaseDeclarations(source, true).some((declared) => declared.name === name)) return true;
  const text = stripComments(source);
  const imports = namedImports(source);
  for (const match of text.matchAll(NAMED_EXPORT)) {
    if (match[1] !== undefined) continue;
    for (const binding of bindings(match[2] ?? '')) {
      if (binding.local !== name) continue;
      // `export { a as name } from './x'`, or `export { a as name }` of an import.
      const via = match[4] ?? imports.find((one) => one.local === binding.imported)?.from;
      const imported =
        match[4] === undefined
          ? imports.find((one) => one.local === binding.imported)?.imported
          : binding.imported;
      const target = via === undefined ? undefined : resolveModule(index, path, via);
      if (target !== undefined && imported !== undefined) {
        if (await exportsHandle(index, target, imported, hops + 1)) return true;
      }
    }
  }
  for (const match of text.matchAll(STAR_EXPORT)) {
    const target = resolveModule(index, path, match[2] as string);
    if (target !== undefined && (await exportsHandle(index, target, name, hops + 1))) return true;
  }
  return false;
}

/**
 * Every local name in the file at `path` that holds a `database(…)` handle, with the offsets of
 * the names it declares itself — those are the handle, never a binding that shadows it.
 */
export async function handleRoots(
  index: HandleIndex,
  path: string,
  source: string,
): Promise<ReadonlyMap<string, ReadonlySet<number>>> {
  const roots = new Map<string, Set<number>>();
  for (const { name, at } of databaseDeclarations(source, false)) {
    roots.set(name, (roots.get(name) ?? new Set()).add(at));
  }
  for (const binding of namedImports(source)) {
    const target = resolveModule(index, path, binding.from);
    if (target !== undefined && (await exportsHandle(index, target, binding.imported))) {
      roots.set(binding.local, roots.get(binding.local) ?? new Set());
    }
  }
  return roots;
}
