// What Babel's own scope analysis says of a file's identifiers, for `solid-2-effect-split`: which
// name an import binding (a shadowing parameter is a different function), which a later assignment
// can change (a split moves its evaluation after the read), and which provably hold a function.

/// <reference path="../../types/babel-modules.d.ts" />

import type { AstNode } from './filtered-write-chain-ast';

export interface FileBindings {
  /** The start offset of every identifier named one of the asked names, bound by an import. */
  readonly imported: ReadonlySet<number>;
  /** The start offset of every identifier whose binding in the file is assigned after it is made. */
  readonly reassigned: ReadonlySet<number>;
  /** The start offset of every identifier bound to a function: declared, or a never-reassigned const. */
  readonly functions: ReadonlySet<number>;
}

const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression']);

/** A binding whose declaration is a function, or a constant initialised with one. */
function holdsFunction(binding: unknown): boolean {
  if (read(binding, 'constant') !== true) return false;
  const node = read(read(binding, 'path'), 'node');
  const type = read(node, 'type');
  if (type === 'FunctionDeclaration') return true;
  return type === 'VariableDeclarator' && FUNCTIONS.has(String(read(read(node, 'init'), 'type')));
}

const read = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

/** One traversal: both sets, keyed by where the identifier starts. */
export async function fileBindings(ast: AstNode, names: readonly string[]): Promise<FileBindings> {
  const { traverse } = await import('@babel/core');
  const imported = new Set<number>();
  const reassigned = new Set<number>();
  const functions = new Set<number>();
  traverse(ast, {
    enter(path) {
      const { node } = path;
      if (node.type !== 'Identifier' || node.name === undefined) return;
      if (typeof node.start !== 'number') return;
      const binding = path.scope.getBinding(node.name);
      if (read(binding, 'constant') === false) reassigned.add(node.start);
      if (holdsFunction(binding)) functions.add(node.start);
      if (names.includes(node.name) && read(binding, 'kind') === 'module') imported.add(node.start);
    },
  });
  return { imported, reassigned, functions };
}
