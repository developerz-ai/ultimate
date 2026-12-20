// The module specifiers a source file names — import/export `from`, `import()`, `require()`,
// `mock.module()`, `import('…')` types — read off Babel's tree, and where a relative one lands in
// the app: the file it names and how it was spelled, so a moved file can be named the same way.

// why: Bun exposes no posix path join/relative; app paths are posix whatever the host.
import { posix } from 'node:path';
import type { CodemodApp } from './codemod';
import {
  type AstNode,
  child,
  children,
  field,
  identifier,
  isCall,
  memberName,
  walk,
} from './filtered-write-chain-ast';

export interface Specifier {
  /** The string literal's span, quotes included. */
  readonly start: number;
  readonly end: number;
  readonly value: string;
}

const DECLARATIONS = new Set([
  'ImportDeclaration',
  'ExportNamedDeclaration',
  'ExportAllDeclaration',
]);

const literal = (node: AstNode | undefined): Specifier | undefined => {
  const value = node?.type === 'StringLiteral' ? field(node, 'value') : undefined;
  return node !== undefined && typeof value === 'string'
    ? { start: node.start, end: node.end, value }
    : undefined;
};

/** A call whose first argument is a module: `import(…)`, `require(…)`, `mock.module(…)`. */
const loadsModule = (call: AstNode): boolean => {
  const callee = child(call, 'callee');
  return (
    callee?.type === 'Import' || identifier(callee) === 'require' || memberName(callee) === 'module'
  );
};

export function specifiersOf(ast: AstNode): readonly Specifier[] {
  const found: Specifier[] = [];
  walk(ast, ({ node }) => {
    let named: Specifier | undefined;
    if (DECLARATIONS.has(node.type)) named = literal(child(node, 'source'));
    else if (node.type === 'ImportExpression') named = literal(child(node, 'source'));
    else if (isCall(node) && loadsModule(node)) named = literal(children(node, 'arguments')[0]);
    else if (node.type === 'TSImportType') {
      const argument = child(node, 'argument');
      named = literal(argument?.type === 'TSLiteralType' ? child(argument, 'literal') : argument);
    }
    if (named !== undefined) found.push(named);
  });
  return found;
}

/** How a relative specifier reached its file: as written, an extension added, swapped, or index. */
export type Spelling = 'exact' | 'added' | 'swapped' | 'index';

export interface Resolved {
  readonly path: string;
  readonly spelling: Spelling;
}

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'];

export const isRelative = (value: string): boolean =>
  value === '.' || value === '..' || value.startsWith('./') || value.startsWith('../');

/** The app file a relative specifier in `from` names, or undefined when it names none. */
export async function resolveRelative(
  app: CodemodApp,
  from: string,
  value: string,
): Promise<Resolved | undefined> {
  const base = posix.join(posix.dirname(from), value);
  const ext = posix.extname(base);
  if (ext !== '' && (await app.exists(base))) return { path: base, spelling: 'exact' };
  for (const added of SOURCE_EXTENSIONS) {
    if (await app.exists(`${base}${added}`)) return { path: `${base}${added}`, spelling: 'added' };
  }
  if (ext === '.js' || ext === '.jsx') {
    const stem = base.slice(0, -ext.length);
    for (const swapped of ['.ts', '.tsx']) {
      if (await app.exists(`${stem}${swapped}`)) {
        return { path: `${stem}${swapped}`, spelling: 'swapped' };
      }
    }
  }
  for (const index of ['index.ts', 'index.tsx']) {
    const path = posix.join(base, index);
    if (await app.exists(path)) return { path, spelling: 'index' };
  }
  return undefined;
}

/** The specifier from `fromFile` to `target`, spelled the way `original` was. */
export function respell(fromFile: string, target: string, original: string, how: Spelling): string {
  const ext = posix.extname(target);
  const named =
    how === 'added'
      ? target.slice(0, -ext.length)
      : how === 'swapped'
        ? `${target.slice(0, -ext.length)}${posix.extname(original)}`
        : how === 'index'
          ? posix.dirname(target)
          : target;
  const relative = posix.relative(posix.dirname(fromFile), named);
  return relative.startsWith('.') ? relative : `./${relative}`;
}
