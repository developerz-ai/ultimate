// major 32: Solid 2's `createEffect` takes a compute and an apply; the one-function form is gone.
// The shapes `solid-2-effect-shapes.ts` proves split here, printed as Biome prints a two-function
// call; every other one-function effect is listed at its line and left as written. The apply runs
// untracked in Solid 2, so a sink that reads a signal of its own stops tracking it: review the diff.

// Solid 2 takes what an apply answers for its cleanup, and throws on any other value: the first
// release of this split wrote such applies. One answering a signal's setter gains a block body.

import type { Codemod, CodemodApp, CodemodResult, CodemodSkip } from './codemod';
import { mergeResults } from './engine-edits';
import {
  type AstNode,
  applyEdits,
  child,
  children,
  field,
  identifier,
  isCall,
  isNode,
  parseSource,
  type TextEdit,
  walk,
} from './filtered-write-chain-ast';
import { fileBindings } from './solid-2-bindings';
import { type BoundAt, lateRead } from './solid-2-effect-reads';
import { type EffectScope, type EffectSplit, effectShape } from './solid-2-effect-shapes';
import { type AppFormat, appFormat, fitsWidth, reindent } from './solid-2-format';
import { importWithout, plainImport } from './solid-2-import-edit';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const lineOf = (source: string, index: number): number => source.slice(0, index).split('\n').length;

/** The local names `solid-js` binds the calls read here to, and that import. */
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
    if (effect === undefined) continue;
    const signals = [local('createSignal'), local('createOptimistic')];
    return { statement, effect, cleanup: local('onCleanup'), signals };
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
  const body = `${inner}${format.unit}`;
  const lines = [`${inner}() => ${split.compute},`, `${inner}(${split.param}) => {`];
  if (split.apply.kind === 'call') lines.push(`${body}${split.apply.text};`);
  else {
    const { statements, cleanup } = split.apply;
    for (const statement of statements) {
      const moved = reindent(source, statement, body);
      if (moved === undefined) return { why: MOVES_LITERAL };
      lines.push(moved);
    }
    if (cleanup !== undefined) {
      const moved = reindent(source, cleanup.fn, body);
      if (moved === undefined) return { why: MOVES_LITERAL };
      lines.push(`${body}return ${moved.slice(body.length)};`);
    }
  }
  lines.push(`${inner}},`);
  const text = `(\n${lines.join('\n')}\n${indent})`;
  return fitsWidth(`${indent}${text}`, format)
    ? { text }
    : { why: `split, it would pass the formatter's ${format.width} columns` };
}

/**
 * The block body an apply answering a signal's setter or read needs, as `(v) => setSeen(v)` does:
 * neither value is ever a cleanup. Any other sink may return its disposer, so it is left alone.
 */
function answersSignal(
  source: string,
  call: AstNode,
  signals: readonly (string | undefined)[],
  names: BoundAt,
  format: AppFormat,
): TextEdit | undefined {
  const apply = children(call, 'arguments')[1];
  const answer = apply?.type === 'ArrowFunctionExpression' ? child(apply, 'body') : undefined;
  const callee = isCall(answer) ? child(answer, 'callee') : undefined;
  const made = callee?.type === 'Identifier' ? names.get(callee.start)?.value : undefined;
  const maker = isCall(made) ? identifier(child(made, 'callee')) : undefined;
  if (apply === undefined || answer === undefined || maker === undefined) return undefined;
  if (!signals.includes(maker) || !/=>\s*$/.test(source.slice(apply.start, answer.start))) {
    return undefined;
  }
  const lineStart = source.lastIndexOf('\n', apply.start - 1) + 1;
  const indent = /^[ \t]*/.exec(source.slice(lineStart))?.[0] ?? '';
  const moved = reindent(source, answer, `${indent}${format.unit}`);
  if (moved === undefined) return undefined;
  return { start: answer.start, end: answer.end, text: `{\n${moved};\n${indent}}` };
}

const LOSES_COMMENT = 'a comment sits between the parts the split moves, and would be lost';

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
  const { imported, reassigned, functions, bound } = await fileBindings(ast, names);
  const list = field(ast, 'comments');
  const comments = Array.isArray(list) ? list.filter(isNode) : [];
  const scopeAt = (call: AstNode): EffectScope => ({
    isCleanup: (callee) =>
      callee !== undefined && identifier(callee) === solid.cleanup && imported.has(callee.start),
    reassigned: (node) => reassigned.has(node.start),
    holdsFunction: (node) => functions.has(node.start),
    late: (read) => lateRead(read, call.start, bound),
  });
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
    const shape = effectShape(source, node, scopeAt(node));
    if (shape.kind === 'solid-2') {
      const repair = answersSignal(source, node, solid.signals, bound, format);
      if (repair !== undefined) edits.push(repair);
      return;
    }
    const at = `createEffect(…) at line ${lineOf(source, node.start)}, not split`;
    const hint = 'write createEffect(() => read(), (value) => { … }) by hand';
    if (shape.kind === 'skip') {
      skipped.push({ path, reason: `${at}: ${shape.why}; ${hint}` });
      return;
    }
    const lineStart = source.lastIndexOf('\n', node.start - 1) + 1;
    const indent = source.slice(lineStart, node.start);
    const ownLine = parent?.type === 'ExpressionStatement' && /^[ \t]*$/.test(indent);
    const { apply, moved } = shape.split;
    const cleanup = apply.kind === 'statements' ? apply.cleanup : undefined;
    const within = (one: AstNode, outer: AstNode): boolean =>
      outer.start <= one.start && one.end <= outer.end;
    const lost = comments.some(
      (comment) => within(comment, node) && !moved.some((part) => within(comment, part)),
    );
    const printed = !ownLine
      ? { why: 'it is not a statement of its own' }
      : lost
        ? { why: LOSES_COMMENT }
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
    'a one-function createEffect that is one sink around one read, or a setTimeout debounce, becomes compute and apply; an apply that answers a signal setter becomes a block; the rest is listed',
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
