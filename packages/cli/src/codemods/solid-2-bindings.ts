// What Babel's own scope analysis says of a file's identifiers, for `solid-2-effect-split`: which
// name an import binding (a shadowing parameter is a different function), which a later assignment
// can change (a split moves its evaluation after the read), and what each reference is bound to.

/// <reference path="../../types/babel-modules.d.ts" />

import type { AstNode } from './filtered-write-chain-ast';

/** What a referenced name is bound to in its file. */
export interface Bound {
  /** `global`: nothing in the file. `variable`: a `let` or `var`, or anything assigned again. */
  readonly kind: 'param' | 'import' | 'const' | 'function' | 'variable' | 'global';
  /** Where the name is declared; -1 for a global. */
  readonly at: number;
  /** Where it holds its value from: the end of a const's initialiser, 0 when that is on entry. */
  readonly ready: number;
  /** A const's initialiser, or the declared function itself. */
  readonly value?: AstNode;
}

export interface FileBindings {
  /** The start offset of every identifier named one of the asked names, bound by an import. */
  readonly imported: ReadonlySet<number>;
  /** The start offset of every identifier whose binding in the file is assigned after it is made. */
  readonly reassigned: ReadonlySet<number>;
  /** The start offset of every identifier bound to a function: declared, or a never-reassigned const. */
  readonly functions: ReadonlySet<number>;
  /** What each identifier that reads a value is bound to; no entry is a key, a property or a type. */
  readonly bound: ReadonlyMap<number, Bound>;
}

export const FUNCTIONS: ReadonlySet<string> = new Set([
  'ArrowFunctionExpression',
  'FunctionExpression',
  'FunctionDeclaration',
]);

/** The TypeScript nodes that wrap a value; every other `TS…` node is a type, and names none. */
const TS_VALUE = new Set([
  'TSAsExpression',
  'TSInstantiationExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);

const read = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

function boundOf(binding: unknown): Bound {
  if (binding === undefined || binding === null) return { kind: 'global', at: -1, ready: 0 };
  const declared = read(read(binding, 'identifier'), 'start');
  const at = typeof declared === 'number' ? declared : -1;
  const kind = read(binding, 'kind');
  // First: `import { a }` spells one node twice, and Babel counts the second as a reassignment.
  if (kind === 'module') return { kind: 'import', at, ready: 0 };
  if (read(binding, 'constant') !== true) return { kind: 'variable', at, ready: 0 };
  if (kind === 'param') return { kind: 'param', at, ready: 0 };
  const node = read(read(binding, 'path'), 'node') as AstNode;
  if (node.type === 'FunctionDeclaration') return { kind: 'function', at, ready: 0, value: node };
  const init = read(node, 'init') as AstNode | null | undefined;
  if (!init) return { kind: 'variable', at, ready: 0 };
  if (FUNCTIONS.has(init.type)) return { kind: 'function', at, ready: node.end, value: init };
  // A `let` nothing assigns may still be a DOM ref: JSX's `ref={el}` writes it, and Babel sees no write.
  return { kind: kind === 'const' ? 'const' : 'variable', at, ready: node.end, value: init };
}

/** Whether an identifier reads a value where it stands: no key, property name, label or type. */
function readsValue(path: unknown): boolean {
  const asks = read(path, 'isReferencedIdentifier');
  if (typeof asks !== 'function' || Reflect.apply(asks, path, []) !== true) return false;
  let at = path;
  while (TS_VALUE.has(String(read(read(at, 'parent'), 'type')))) at = read(at, 'parentPath');
  return !String(read(read(at, 'parent'), 'type')).startsWith('TS');
}

/** One traversal, every fact keyed by where the identifier starts. */
export async function fileBindings(ast: AstNode, names: readonly string[]): Promise<FileBindings> {
  const { traverse } = await import('@babel/core');
  const imported = new Set<number>();
  const reassigned = new Set<number>();
  const functions = new Set<number>();
  const bound = new Map<number, Bound>();
  traverse(ast, {
    enter(path) {
      const { node } = path;
      if (node.type !== 'Identifier' || node.name === undefined) return;
      if (typeof node.start !== 'number') return;
      const binding = path.scope.getBinding(node.name);
      const fact = boundOf(binding);
      if (fact.kind !== 'import' && read(binding, 'constant') === false) reassigned.add(node.start);
      if (fact.kind === 'function') functions.add(node.start);
      if (names.includes(node.name) && fact.kind === 'import') imported.add(node.start);
      if (readsValue(path)) bound.set(node.start, fact);
    },
  });
  return { imported, reassigned, functions, bound };
}
