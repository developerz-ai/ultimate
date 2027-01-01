// An app source file read as Babel's syntax tree, for the codemods that rewrite calls in it
// (`filtered-write-chain`, `all-bounded`, `on-mount`): parse or say it could not, walk every node
// with its parent, and the app's formatter width — an edit that overflows it fails `x verify`'s lint.

/// <reference path="../../types/babel-modules.d.ts" />

import { BABEL_ALONE } from '../babel-alone';
import type { CodemodApp } from './codemod';

/** A syntax node: its kind and its source span. Every other field is read through `field`. */
export interface AstNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

/** A tree's bookkeeping, never a child: walking it would visit comments and positions as code. */
const NOT_CHILDREN = new Set([
  'loc',
  'extra',
  'leadingComments',
  'trailingComments',
  'innerComments',
]);

export const isNode = (value: unknown): value is AstNode =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { type?: unknown }).type === 'string' &&
  typeof (value as { start?: unknown }).start === 'number' &&
  typeof (value as { end?: unknown }).end === 'number';

export const field = (node: AstNode, key: string): unknown =>
  (node as unknown as Record<string, unknown>)[key];

export const child = (node: AstNode | undefined, key: string): AstNode | undefined => {
  const value = node === undefined ? undefined : field(node, key);
  return isNode(value) ? value : undefined;
};

export const children = (node: AstNode | undefined, key: string): readonly AstNode[] => {
  const value = node === undefined ? undefined : field(node, key);
  return Array.isArray(value) ? value.filter(isNode) : [];
};

/** An `Identifier`'s name; undefined for any other node. */
export const identifier = (node: AstNode | undefined): string | undefined => {
  if (node?.type !== 'Identifier') return undefined;
  const name = field(node, 'name');
  return typeof name === 'string' ? name : undefined;
};

/** A non-computed member's property name: `.where` in `db.posts.where`. */
export const memberName = (node: AstNode | undefined): string | undefined =>
  (node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression') &&
  field(node, 'computed') !== true
    ? identifier(child(node, 'property'))
    : undefined;

export const isCall = (node: AstNode | undefined): node is AstNode =>
  node?.type === 'CallExpression' || node?.type === 'OptionalCallExpression';

/**
 * The file's tree, or undefined when Babel refuses it. JSX only in a `.tsx`: in a `.ts` file
 * `<T>(x: T) => x` is a generic arrow, which the JSX grammar would read as an element.
 */
export async function parseSource(source: string, path: string): Promise<AstNode | undefined> {
  const { parseAsync } = await import('@babel/core');
  const plugins =
    path.endsWith('.tsx') || path.endsWith('.jsx') ? ['typescript', 'jsx'] : ['typescript'];
  try {
    const ast = await parseAsync(source, {
      filename: path,
      ...BABEL_ALONE,
      parserOpts: { plugins },
    });
    return isNode(ast) ? ast : undefined;
  } catch {
    return undefined;
  }
}

export interface Visit {
  readonly node: AstNode;
  readonly parent: AstNode | undefined;
  /** The parent's field holding `node`: `callee`, `arguments`, `body`… */
  readonly key: string | undefined;
}

/** Every node under `root`, parents before children. An explicit stack: no recursion depth. */
export function walk(root: AstNode, visit: (step: Visit) => void): void {
  const stack: Visit[] = [{ node: root, parent: undefined, key: undefined }];
  for (let step = stack.pop(); step !== undefined; step = stack.pop()) {
    visit(step);
    const { node } = step;
    const next: Visit[] = [];
    for (const [key, value] of Object.entries(node)) {
      if (NOT_CHILDREN.has(key)) continue;
      const list: readonly unknown[] = Array.isArray(value) ? value : [value];
      for (const item of list) if (isNode(item)) next.push({ node: item, parent: node, key });
    }
    // Reversed onto the stack, so the walk pops them in source order.
    next.sort((a, b) => b.node.start - a.node.start);
    stack.push(...next);
  }
}

export interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** `edits` applied back to front, so each one's offsets are still the original text's. */
export const applyEdits = (source: string, edits: readonly TextEdit[]): string =>
  [...edits]
    .sort((a, b) => b.start - a.start)
    .reduce(
      (text, { start, end, text: put }) => text.slice(0, start) + put + text.slice(end),
      source,
    );

/** Biome's own default, for an app with no `formatter.lineWidth` it can read. */
const BIOME_DEFAULT_WIDTH = 80;

/**
 * The widest line the app's formatter keeps: `javascript.formatter.lineWidth`, else
 * `formatter.lineWidth`, from `biome.json(c)`. A file this cannot read answers Biome's default.
 */
export async function appLineWidth(app: CodemodApp): Promise<number> {
  for (const path of ['biome.json', 'biome.jsonc']) {
    const text = await app.read(path);
    if (text === undefined) continue;
    let config: unknown;
    try {
      // JSONC, as Biome reads it: comments and trailing commas are valid in either file.
      config = Bun.JSONC.parse(text);
    } catch {
      return BIOME_DEFAULT_WIDTH;
    }
    const width = (at: unknown): number | undefined => {
      const value =
        typeof at === 'object' && at !== null
          ? (at as { lineWidth?: unknown }).lineWidth
          : undefined;
      return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
    };
    const root = typeof config === 'object' && config !== null ? config : {};
    const js = (root as { javascript?: { formatter?: unknown } }).javascript?.formatter;
    return width(js) ?? width((root as { formatter?: unknown }).formatter) ?? BIOME_DEFAULT_WIDTH;
  }
  return BIOME_DEFAULT_WIDTH;
}

/** The full line holding `index`, and where it starts. */
export function lineAround(source: string, index: number): { start: number; end: number } {
  const start = source.lastIndexOf('\n', index - 1) + 1;
  const newline = source.indexOf('\n', index);
  return { start, end: newline === -1 ? source.length : newline };
}
