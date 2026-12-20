// What Babel's own scope analysis says of a file's identifiers, for `solid-2-effect-split`: which
// name an import binding (a parameter that shadows `createEffect` is a different function), and
// which a later assignment can change (a split moves its evaluation after the read).

/// <reference path="../../types/babel-modules.d.ts" />

import type { AstNode } from './filtered-write-chain-ast';

export interface FileBindings {
  /** The start offset of every identifier named one of the asked names, bound by an import. */
  readonly imported: ReadonlySet<number>;
  /** The start offset of every identifier whose binding in the file is assigned after it is made. */
  readonly reassigned: ReadonlySet<number>;
}

const read = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

/** One traversal: both sets, keyed by where the identifier starts. */
export async function fileBindings(ast: AstNode, names: readonly string[]): Promise<FileBindings> {
  const { traverse } = await import('@babel/core');
  const imported = new Set<number>();
  const reassigned = new Set<number>();
  traverse(ast, {
    enter(path) {
      const { node } = path;
      if (node.type !== 'Identifier' || node.name === undefined) return;
      if (typeof node.start !== 'number') return;
      const binding = path.scope.getBinding(node.name);
      if (read(binding, 'constant') === false) reassigned.add(node.start);
      if (names.includes(node.name) && read(binding, 'kind') === 'module') imported.add(node.start);
    },
  });
  return { imported, reassigned };
}
