// Which identifiers in a file are Bun's `mock`, by Babel's scope at each use: `mock`, `stub` from
// `{ mock as stub }` and `bt` from `* as bt` imported from `bun:test`. A parameter that shadows
// one is not it, so `.module(…)` on it is no proven module mock.

/// <reference path="../../types/babel-modules.d.ts" />

import type { AstNode } from './filtered-write-chain-ast';

export interface MockBindings {
  /** Start offsets of identifiers bound to `bun:test`'s `mock`. */
  readonly mocks: ReadonlySet<number>;
  /** Start offsets of identifiers bound to `import * as … from 'bun:test'`. */
  readonly namespaces: ReadonlySet<number>;
}

const read = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

export async function mockBindings(ast: AstNode): Promise<MockBindings> {
  const mocks = new Set<number>();
  const namespaces = new Set<number>();
  const { traverse } = await import('@babel/core');
  traverse(ast, {
    enter(path) {
      const { node } = path;
      if (node.type !== 'Identifier' || node.name === undefined) return;
      if (typeof node.start !== 'number') return;
      const binding = path.scope.getBinding(node.name);
      if (read(binding, 'kind') !== 'module') return;
      const bindingPath = read(binding, 'path');
      const declaration = read(read(bindingPath, 'parent'), 'source');
      if (read(declaration, 'value') !== 'bun:test') return;
      const specifier = read(bindingPath, 'node');
      const type = read(specifier, 'type');
      if (type === 'ImportNamespaceSpecifier') namespaces.add(node.start);
      else if (type === 'ImportSpecifier' && read(read(specifier, 'imported'), 'name') === 'mock') {
        mocks.add(node.start);
      }
    },
  });
  return { mocks, namespaces };
}
