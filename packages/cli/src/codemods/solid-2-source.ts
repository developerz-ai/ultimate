// Read import syntax and lexical bindings before rewriting an app's Solid source.

/// <reference path="../../types/babel-modules.d.ts" />

import type { BabelPath } from '@babel/core';
import { BABEL_ALONE } from '../babel-alone';

export async function visitSolidSource(
  source: string,
  filename: string,
  enter: (path: BabelPath) => void,
): Promise<boolean> {
  const { parseAsync, traverse } = await import('@babel/core');
  let ast: unknown;
  try {
    ast = await parseAsync(source, {
      filename,
      ...BABEL_ALONE,
      parserOpts: { plugins: ['typescript', 'jsx'] },
    });
  } catch {
    return false;
  }
  traverse(ast, { enter });
  return true;
}
