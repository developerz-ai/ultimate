// major 32: Solid 2's `createEffect` takes a compute and an apply; the one-function form is gone.
// The shapes `solid-2-effect-shapes.ts` proves split here, printed as Biome prints a two-function
// call; every other one-function effect is listed at its line and left as written. The apply runs
// untracked in Solid 2, so a sink that reads a signal of its own stops tracking it: review the diff.

import type { Codemod, CodemodApp, CodemodResult, CodemodSkip } from './codemod';
import { mergeResults } from './engine-edits';
import {
  type AstNode,
  applyEdits,
  child,
  children,
  field,
  identifier,
  parseSource,
  type TextEdit,
  walk,
} from './filtered-write-chain-ast';
import { fileBindings } from './solid-2-bindings';
import { type EffectScope, type EffectSplit, effectShape } from './solid-2-effect-shapes';
import { type AppFormat, appFormat, fitsWidth, reindent } from './solid-2-format';
import { importWithout, plainImport } from './solid-2-import-edit';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const lineOf = (source: string, index: number): number => source.slice(0, index).split('\n').length;

/** The local names `solid-js` binds `createEffect` and `onCleanup` to, and that import. */
function solidImport(ast: AstNode) {
  for (const statement of children(child(ast, 'program'), 'body')) {
    if (statement.type !== 'ImportDeclaration') continue;
    if (field(child(statement, 'source') as AstNode, 'value') !== 'solid-js') continue;
    const local = (name: string) =>
      identifier(
        child(
          children(statement, 'specifiers').find(
            (s) => s.type === 'ImportSpecifier' && identifier(child(s, 'imported')) === name,
          ),
          'local',
        ),
      );
    const effect = local('createEffect');
    if (effect !== undefined) return { statement, effect, cleanup: local('onCleanup') };
  }
  return undefined;
}

const MOVES_LITERAL =
  'a string spanning lines would move with it, and reindenting changes its bytes';

/** The split call as Biome prints it, its first line at `indent`; or why it cannot be. */
function render(
  source: string,
  split: EffectSplit,
  indent: string,
  format: AppFormat,
): { readonly text: string } | { readonly why: string } {
  const inner = `${indent}${format.unit}`;
  const lines = [`${inner}() => ${split.compute},`];
  if (split.block === undefined) {
    lines.push(`${inner}(${split.param}) => ${split.apply},`);
  } else {
    const body = `${inner}${format.unit}`;
    lines.push(`${inner}(${split.param}) => {`);
    for (const statement of split.block.statements) {
      const moved = reindent(source, statement, body);
      if (moved === undefined) return { why: MOVES_LITERAL };
      lines.push(moved);
    }
    const { cleanup } = split.block;
    if (cleanup !== undefined) {
      const moved = reindent(source, cleanup.fn, body);
      if (moved === undefined) return { why: MOVES_LITERAL };
      lines.push(`${body}return ${moved.slice(body.length)};`);
    }
    lines.push(`${inner}},`);
  }
  const text = `(\n${lines.join('\n')}\n${indent})`;
  return fitsWidth(`${indent}${text}`, format)
    ? { text }
    : { why: `split, it would pass the formatter's ${format.width} columns` };
}

async function migrate(app: CodemodApp, path: string, format: AppFormat): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined || !source.includes('createEffect')) return NOTHING;
  const ast = await parseSource(source, path);
  if (ast === undefined) {
    const reason =
      'could not parse this source, so its one-function createEffect calls were left alone; give each a compute and an apply by hand';
    return { changed: [], skipped: [{ path, reason }] };
  }
  const solid = solidImport(ast);
  if (solid === undefined) return NOTHING;
  const names = [solid.effect, solid.cleanup].filter((name) => name !== undefined);
  const { imported, reassigned, functions } = await fileBindings(ast, names);
  const scope: EffectScope = {
    isCleanup: (callee) =>
      callee !== undefined && identifier(callee) === solid.cleanup && imported.has(callee.start),
    reassigned: (node) => reassigned.has(node.start),
    holdsFunction: (node) => functions.has(node.start),
  };
  // A declaration a comment sits in is never reprinted: its debounces are listed instead.
  const importReprintable = plainImport(source, solid.statement);
  const edits: TextEdit[] = [];
  const skipped: CodemodSkip[] = [];
  /** Where each `onCleanup` callee the splits remove starts. */
  const removed: number[] = [];
  walk(ast, ({ node, parent }) => {
    if (node.type !== 'CallExpression') return;
    const effect = child(node, 'callee');
    if (identifier(effect) !== solid.effect || !imported.has(effect?.start ?? -1)) return;
    // An effect inside one already being moved travels with its text, untouched.
    if (edits.some((edit) => edit.start <= node.start && node.end <= edit.end)) return;
    const shape = effectShape(source, node, scope);
    if (shape.kind === 'solid-2') return;
    const at = `createEffect(…) at line ${lineOf(source, node.start)}, not split`;
    const hint = 'write createEffect(() => read(), (value) => { … }) by hand';
    if (shape.kind === 'skip') {
      skipped.push({ path, reason: `${at}: ${shape.why}; ${hint}` });
      return;
    }
    const lineStart = source.lastIndexOf('\n', node.start - 1) + 1;
    const indent = source.slice(lineStart, node.start);
    const ownLine = parent?.type === 'ExpressionStatement' && /^[ \t]*$/.test(indent);
    const cleanup = shape.split.block?.cleanup;
    const printed = !ownLine
      ? { why: 'it is not a statement of its own' }
      : cleanup !== undefined && !importReprintable
        ? { why: 'its onCleanup import holds a comment or a default, so it is not reprinted' }
        : render(source, shape.split, indent, format);
    if ('why' in printed) {
      skipped.push({ path, reason: `${at}: ${printed.why}; ${hint}` });
      return;
    }
    edits.push({ start: (effect as AstNode).end, end: node.end, text: printed.text });
    if (cleanup !== undefined) removed.push(cleanup.callee.start);
  });
  if (edits.length === 0) return { changed: [], skipped };
  const importEdit = removed.length > 0 ? unusedCleanup(source, ast, solid, removed, format) : [];
  await app.write(path, applyEdits(source, [...edits, ...importEdit]));
  return { changed: [path], skipped };
}

/**
 * The `onCleanup` import, dropped when no reference survives: every one that is not a callee a
 * split removed — a timer's own `onCleanup` moves with its text, and still needs the import.
 */
function unusedCleanup(
  source: string,
  ast: AstNode,
  solid: NonNullable<ReturnType<typeof solidImport>>,
  removed: readonly number[],
  format: AppFormat,
): readonly TextEdit[] {
  let left = 0;
  walk(ast, ({ node, key }) => {
    if (identifier(node) !== solid.cleanup || key === 'local' || key === 'imported') return;
    if (!removed.includes(node.start)) left += 1;
  });
  if (left > 0 || solid.cleanup === undefined) return [];
  return importWithout(source, solid.statement, solid.cleanup, format);
}

export const codemod: Codemod = {
  id: 'solid-2-effect-split',
  since: '32.0.0',
  shippedIn: '33.1.0',
  summary:
    'a one-function createEffect that is one sink around one read, or a setTimeout debounce, becomes compute and apply; the rest is listed',
  async run(app) {
    const format = await appFormat(app);
    const results: CodemodResult[] = [];
    for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
      if (path.includes('/node_modules/') || /\.d\.ts$/.test(path)) continue;
      results.push(await migrate(app, path, format));
    }
    return mergeResults(results);
  },
};
