// Which names in an app file are Ultimate table-handle roots — a `database(…)` result from
// `@ultimat3/entity`, declared in the file or imported from the app package that exports one. The
// `filtered-write-chain` codemod rewrites a call only on such a root: a hand-written `Repo` reached
// as `db.posts` keeps its own `updateWhere`, and a name this cannot resolve is reported, not guessed.

// why: Bun ships no path normaliser; a relative import is resolved against the importing file.
import { posix } from 'node:path';
import { maskLiterals, stripComments } from '@ultimat3/core';
import type { CodemodApp } from './codemod';

const ENTITY = '@ultimat3/entity';

interface ImportBinding {
  readonly imported: string;
  readonly local: string;
  readonly from: string;
}

const NAMED_IMPORT = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(['"])([^'"\n]+)\2/g;
const BINDING = /^(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/;

/** Every value name a file imports by `import { … } from '…'`; type-only bindings are not values. */
function namedImports(source: string): readonly ImportBinding[] {
  const found: ImportBinding[] = [];
  for (const match of stripComments(source).matchAll(NAMED_IMPORT)) {
    if (/^import\s+type\b/.test(match[0])) continue;
    for (const part of (match[1] ?? '').split(',')) {
      const binding = BINDING.exec(part.trim());
      if (binding === null || /^type\s/.test(part.trim())) continue;
      const imported = binding[1] as string;
      found.push({ imported, local: binding[2] ?? imported, from: match[3] as string });
    }
  }
  return found;
}

/** `[export] const NAME[: T] = CALLEE(` at the start of a statement, read from masked text. */
const declaredBy = (callee: string, exported: boolean): RegExp =>
  new RegExp(
    `(?:^|[;{}\\n])\\s*${exported ? 'export\\s+' : '(?:export\\s+)?'}(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;]*)?=\\s*${callee.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?:<[^(;]*>)?\\(`,
    'g',
  );

/** The names a file binds to a `database(…)` call; only the exported ones when `exported`. */
function databaseDeclarations(source: string, exported: boolean): readonly string[] {
  const callees = namedImports(source)
    .filter((binding) => binding.from === ENTITY && binding.imported === 'database')
    .map((binding) => binding.local);
  const masked = maskLiterals(source);
  return callees.flatMap((callee) =>
    [...masked.matchAll(declaredBy(callee, exported))].map((match) => match[1] as string),
  );
}

/** `apps/<a>` / `packages/<p>` — the workspace a path sits in, or `undefined` outside both. */
const workspaceOf = (path: string): string | undefined =>
  /^((?:apps|packages)\/[^/]+)\//.exec(path)?.[1];

/** What one app run knows: each workspace's package name and the handles it exports by name. */
export interface HandleIndex {
  readonly names: ReadonlyMap<string, string>;
  readonly exported: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Built once per run from the files the codemod already globbed. */
export async function handleIndex(app: CodemodApp, paths: readonly string[]): Promise<HandleIndex> {
  const names = new Map<string, string>();
  for (const manifest of await app.glob('{apps,packages}/*/package.json')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse((await app.read(manifest)) ?? '');
    } catch {
      continue;
    }
    const name = Reflect.get(Object(parsed), 'name');
    if (typeof name === 'string') names.set(name, manifest.slice(0, -'/package.json'.length));
  }
  const exported = new Map<string, Set<string>>();
  for (const path of paths) {
    const workspace = workspaceOf(path);
    const source = workspace === undefined ? undefined : await app.read(path);
    if (workspace === undefined || source === undefined || !source.includes(ENTITY)) continue;
    for (const name of databaseDeclarations(source, true)) {
      const held = exported.get(workspace) ?? new Set<string>();
      held.add(name);
      exported.set(workspace, held);
    }
  }
  return { names, exported };
}

/** The workspace an import specifier lands in, from the file at `path`; `undefined` when outside. */
function importedWorkspace(index: HandleIndex, path: string, from: string): string | undefined {
  if (from.startsWith('.')) return workspaceOf(posix.join(posix.dirname(path), from));
  for (const [name, workspace] of index.names) {
    if (from === name || from.startsWith(`${name}/`)) return workspace;
  }
  return undefined;
}

/** Every local name in the file at `path` that holds a `database(…)` handle. */
export function handleRoots(index: HandleIndex, path: string, source: string): ReadonlySet<string> {
  const roots = new Set(databaseDeclarations(source, false));
  for (const binding of namedImports(source)) {
    const workspace = importedWorkspace(index, path, binding.from);
    if (workspace !== undefined && index.exported.get(workspace)?.has(binding.imported) === true) {
      roots.add(binding.local);
    }
  }
  return roots;
}
