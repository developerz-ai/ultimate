// An app's modules as `route-source.ts` reads them: parsed once each, and a name followed from
// where it is used to the declaration it stands for — through an import, a rename, a barrel.

// why: Bun ships no path API; a specifier resolves against its importing file's directory.
import { dirname, join } from 'node:path';
import type { AstNode } from './codemods/filtered-write-chain-ast';
import {
  child,
  children,
  field,
  identifier,
  parseSource,
} from './codemods/filtered-write-chain-ast';
import { hasPathSegment } from './path-segments';
import { posixRelative } from './posix-path';
import { lineIndex } from './ts-scan';

export interface SourceModule {
  /** App-root-relative, POSIX. */
  readonly file: string;
  readonly body: readonly AstNode[];
  /** `file:line` of a node. */
  readonly at: (node: AstNode) => string;
}

/** What a name stands for: a value written in this app, or an export of a package. */
export type Binding =
  | { readonly kind: 'local'; readonly node: AstNode; readonly module: SourceModule }
  | PackageBinding;

interface PackageBinding {
  readonly kind: 'package';
  /** `a or b` when a barrel stars several packages and any of them may export the name. */
  readonly specifier: string;
  readonly name: string;
}

export interface SourceModules {
  /** The module at an app-root-relative path; undefined when it is missing or does not parse. */
  readonly load: (file: string) => Promise<SourceModule | undefined>;
  /** What `name` is inside `module`. */
  readonly named: (module: SourceModule, name: string) => Promise<Binding | undefined>;
  /** What `module` exports as `name`. */
  readonly exported: (module: SourceModule, name: string) => Promise<Binding | undefined>;
}

const stringValue = (node: AstNode | undefined): string | undefined => {
  const value = node?.type === 'StringLiteral' ? field(node, 'value') : undefined;
  return typeof value === 'string' ? value : undefined;
};

/** A specifier's name on either side: `a` and `'a'` are both legal ES module names. */
const moduleName = (node: AstNode | undefined): string | undefined =>
  identifier(node) ?? stringValue(node);

/** The statement itself, or what `export` declares. */
const declarationOf = (statement: AstNode): AstNode =>
  statement.type === 'ExportNamedDeclaration'
    ? (child(statement, 'declaration') ?? statement)
    : statement;

/** The value `name` is declared as at the top level: a `const`'s initializer, or the function. */
function declared(module: SourceModule, name: string): AstNode | undefined {
  for (const statement of module.body) {
    const declaration = declarationOf(statement);
    if (declaration.type === 'FunctionDeclaration') {
      if (identifier(child(declaration, 'id')) === name) return declaration;
    }
    for (const one of children(declaration, 'declarations')) {
      if (identifier(child(one, 'id')) === name) return child(one, 'init');
    }
  }
  return undefined;
}

/** One reader per question: a module is parsed once however many pages lead to it. */
export function sourceModules(root: string): SourceModules {
  const loaded = new Map<string, Promise<SourceModule | undefined>>();

  const read = async (file: string): Promise<SourceModule | undefined> => {
    const handle = Bun.file(join(root, file));
    if (!(await handle.exists())) return undefined;
    const source = await handle.text();
    const ast = await parseSource(source, file);
    if (ast === undefined) return undefined;
    const lineOf = lineIndex(source);
    return {
      file,
      body: children(child(ast, 'program'), 'body'),
      at: (node) => `${file}:${String(lineOf(node.start))}`,
    };
  };
  const load = (file: string): Promise<SourceModule | undefined> => {
    const held = loaded.get(file) ?? read(file);
    loaded.set(file, held);
    return held;
  };

  /** An import's target: a file of this app, or a package named by its specifier. */
  const imported = async (
    from: SourceModule,
    specifier: string,
    name: string,
    seen: ReadonlySet<string>,
  ): Promise<Binding | undefined> => {
    const external: Binding = { kind: 'package', specifier, name };
    let file: string;
    try {
      file = posixRelative(root, Bun.resolveSync(specifier, dirname(join(root, from.file))));
    } catch {
      // Unresolvable here is the module's own import failure, reported by `loadApp`.
      return external;
    }
    if (file.startsWith('../') || hasPathSegment(file, 'node_modules')) return external;
    const module = await load(file);
    return module === undefined ? external : exportOf(module, name, seen);
  };

  const exportOf = async (
    module: SourceModule,
    name: string,
    seen: ReadonlySet<string> = new Set(),
  ): Promise<Binding | undefined> => {
    // Two barrels that re-export each other never answer: the name is nobody's.
    const key = `${module.file}\0${name}`;
    if (seen.has(key)) return undefined;
    const next = new Set([...seen, key]);
    const node = declared(module, name);
    if (node !== undefined) return { kind: 'local', node, module };
    for (const statement of module.body) {
      const source = stringValue(child(statement, 'source'));
      for (const one of children(statement, 'specifiers')) {
        if (one.type !== 'ExportSpecifier' || moduleName(child(one, 'exported')) !== name) continue;
        const local = moduleName(child(one, 'local')) ?? name;
        return source === undefined
          ? nameIn(module, local, next)
          : imported(module, source, local, next);
      }
    }
    const packages: PackageBinding[] = [];
    for (const statement of module.body) {
      if (statement.type !== 'ExportAllDeclaration') continue;
      const source = stringValue(child(statement, 'source'));
      const found = source === undefined ? undefined : await imported(module, source, name, next);
      if (found?.kind === 'local') return found;
      if (found !== undefined) packages.push(found);
    }
    // A package's exports are not read here, so its star may be where the name comes from: said,
    // or the caller takes the name for one nobody exports.
    const [first] = packages;
    if (first === undefined) return undefined;
    return { ...first, specifier: packages.map(({ specifier }) => specifier).join(' or ') };
  };

  const nameIn = async (
    module: SourceModule,
    name: string,
    seen: ReadonlySet<string> = new Set(),
  ): Promise<Binding | undefined> => {
    const node = declared(module, name);
    if (node !== undefined) return { kind: 'local', node, module };
    for (const statement of module.body) {
      if (statement.type !== 'ImportDeclaration') continue;
      const source = stringValue(child(statement, 'source'));
      for (const one of children(statement, 'specifiers')) {
        if (source === undefined || identifier(child(one, 'local')) !== name) continue;
        // A default or a namespace import has no `imported`: the package half still names it.
        return imported(module, source, moduleName(child(one, 'imported')) ?? name, seen);
      }
    }
    return undefined;
  };

  return {
    load,
    named: (module, name) => nameIn(module, name),
    exported: (module, name) => exportOf(module, name),
  };
}
