// Whether an action answers a browser's form itself: a `setRedirect()` reached from its own
// declaration, through the app's helpers and across its files. Read off each file's syntax tree by
// name — a word in a comment, a string or a function the handler never calls is no answer.

import type { AstNode } from './codemods/filtered-write-chain-ast';
import {
  child,
  children,
  field,
  identifier,
  memberName,
  parseSource,
  walk,
} from './codemods/filtered-write-chain-ast';
import { resolveImport } from './module-imports';
import { hasPathSegment } from './path-segments';

/** The one call that answers with a page, and the package it comes from. */
const REDIRECT = { from: '@ultimat3/http', name: 'setRedirect' };
/** How many names deep a handler is followed. Past it the form is reported: no app helper is there. */
const MAX_HOPS = 8;
/** `import * as http`: the module itself, whose names are read off the member after it. */
const NAMESPACE = '*';

/** A name in another module. */
interface Foreign {
  readonly from: string;
  readonly name: string;
}

/** One module's top-level names: what it declares, and what it imports, re-exports or renames. */
interface Names {
  readonly declared: ReadonlyMap<string, AstNode>;
  readonly foreign: ReadonlyMap<string, Foreign>;
  readonly renamed: ReadonlyMap<string, string>;
  /** `export * from`. */
  readonly stars: readonly string[];
}

/** An export or an import may be spelled as a string; the framework's own never are. */
const nameOf = (node: AstNode | undefined): string => identifier(node) ?? '';

const specifierOf = (statement: AstNode): string | undefined => {
  const source = child(statement, 'source');
  const value = source === undefined ? undefined : field(source, 'value');
  return typeof value === 'string' ? value : undefined;
};

function namesOf(ast: AstNode): Names {
  const declared = new Map<string, AstNode>();
  const foreign = new Map<string, Foreign>();
  const renamed = new Map<string, string>();
  const stars: string[] = [];
  const declare = (statement: AstNode | undefined): void => {
    if (statement?.type === 'VariableDeclaration') {
      for (const one of children(statement, 'declarations')) {
        // A destructured name is one of its whole initializer's: each is read as that.
        const id = child(one, 'id');
        if (id === undefined) continue;
        if (id.type === 'Identifier') declared.set(nameOf(id), one);
        else walk(id, ({ node }) => void (identifier(node) && declared.set(nameOf(node), one)));
      }
    } else if (/^(?:Function|Class)Declaration$/.test(statement?.type ?? '')) {
      if (statement !== undefined) declared.set(nameOf(child(statement, 'id')), statement);
    }
  };
  for (const statement of children(child(ast, 'program'), 'body')) {
    const from = specifierOf(statement);
    if (statement.type === 'ImportDeclaration' && from !== undefined) {
      for (const one of children(statement, 'specifiers')) {
        const whole = one.type === 'ImportNamespaceSpecifier';
        const name = whole ? NAMESPACE : nameOf(child(one, 'imported'));
        foreign.set(nameOf(child(one, 'local')), { from, name });
      }
    } else if (statement.type === 'ExportAllDeclaration' && from !== undefined) stars.push(from);
    else if (statement.type === 'ExportNamedDeclaration') {
      declare(child(statement, 'declaration'));
      for (const one of children(statement, 'specifiers')) {
        const [name, exported] = [nameOf(child(one, 'local')), nameOf(child(one, 'exported'))];
        if (from !== undefined) foreign.set(exported, { from, name });
        else if (exported !== name) renamed.set(exported, name);
      }
    } else declare(statement);
  }
  return { declared, foreign, renamed, stars };
}

/** Every name `node` uses as a value, and the member read off it: `http` with `setRedirect`. */
function usedIn(root: AstNode): readonly { readonly name: string; readonly member?: string }[] {
  const used: { name: string; member?: string }[] = [];
  walk(root, ({ node, parent, key }) => {
    const name = identifier(node);
    if (name === undefined || parent === undefined) return;
    // `.name` and `name:` spell a property, not the binding of that name.
    if ((key === 'property' || key === 'key') && field(parent, 'computed') !== true) return;
    const member = key === 'object' ? memberName(parent) : undefined;
    used.push(member === undefined ? { name } : { name, member });
  });
  return used;
}

/** One name in one file, still to be read. */
interface Step {
  readonly file: string;
  readonly name: string;
}

/**
 * One reader per run: a module is read and parsed once, whichever action reaches it. It answers
 * whether `name`, exported by the module at the absolute path `file`, reaches a `setRedirect()`.
 */
export function redirectReader(): (file: string, name: string) => Promise<boolean> {
  const modules = new Map<string, Promise<Names | undefined>>();
  const read = (file: string): Promise<Names | undefined> => {
    let names = modules.get(file);
    if (names === undefined) {
      names = Bun.file(file)
        .text()
        // Unreadable, or not parseable: the load reported it already, and it answers nothing here.
        .then(
          (source) => parseSource(source, file),
          () => undefined,
        )
        .then((ast) => (ast === undefined ? undefined : namesOf(ast)));
      modules.set(file, names);
    }
    return names;
  };
  /** Where a specifier leads, or `undefined` for a package: the framework's own answers nothing. */
  const follow = (from: string, file: string): string | undefined => {
    if (from.startsWith('@ultimat3/')) return undefined;
    const target = resolveImport(from, file);
    if (target === undefined || hasPathSegment(target, 'node_modules')) return undefined;
    return /\.[cm]?[jt]sx?$/.test(target) ? target : undefined;
  };

  /** What one name leads to: the redirect itself, or the names it uses. */
  const next = async ({ file, name }: Step): Promise<'redirect' | readonly Step[]> => {
    const names = await read(file);
    if (names === undefined) return [];
    const renamed = names.renamed.get(name);
    const declaration = names.declared.get(name);
    const used =
      declaration !== undefined ? usedIn(declaration) : [{ name: renamed ?? name, member: '' }];
    const steps: Step[] = [];
    for (const { name: local, member } of used) {
      const foreign = names.foreign.get(local);
      if (foreign === undefined) {
        if (names.declared.has(local) && local !== name) steps.push({ file, name: local });
        continue;
      }
      const there = foreign.name === NAMESPACE ? (member ?? '') : foreign.name;
      if (foreign.from === REDIRECT.from && there === REDIRECT.name) return 'redirect';
      const target = follow(foreign.from, file);
      if (target !== undefined) steps.push({ file: target, name: there });
    }
    if (declaration === undefined && steps.length === 0) {
      for (const star of names.stars) {
        const target = follow(star, file);
        if (target !== undefined) steps.push({ file: target, name });
      }
    }
    return steps;
  };

  return async (file, name) => {
    let level: readonly Step[] = [{ file, name }];
    // A name is read once, so two helpers that call each other end the walk; so does the bound.
    const seen = new Set([`${file}\0${name}`]);
    for (let hop = 0; hop <= MAX_HOPS && level.length > 0; hop += 1) {
      const found: Step[] = [];
      for (const step of level) {
        const steps = await next(step);
        if (steps === 'redirect') return true;
        for (const one of steps) {
          const key = `${one.file}\0${one.name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          found.push(one);
        }
      }
      level = found;
    }
    return false;
  };
}
