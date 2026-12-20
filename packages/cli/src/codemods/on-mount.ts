// major 32: Solid 2 has no `onMount`; `onSettled` runs once the first render settles, and keeps
// a function its callback returns as the teardown. Renamed only where that is the same program:
// every call an inline, synchronous block that returns nothing and calls no Solid primitive (one
// would run unowned). Any other file is reported call by call and left whole, import included.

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

const FROM = 'onMount';
const TO = 'onSettled';
const HINT =
  'Solid 2 has no onMount — write onSettled(() => { … }), return the teardown from it instead of calling onCleanup (onSettled(() => { const stop = start(); return stop; })), and create effects and memos in the component body, where they are owned';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
const ANSWERS = 'its callback answers a value, which onSettled would keep as a teardown';

/** The name a specifier imports: `onMount` in `onMount as mounted`. */
const importedName = (specifier: AstNode): string | undefined => {
  const imported = child(specifier, 'imported');
  const value = imported === undefined ? undefined : field(imported, 'value');
  return identifier(imported) ?? (typeof value === 'string' ? value : undefined);
};

const valueImport = (node: AstNode): boolean =>
  node.type === 'ImportDeclaration' &&
  field(node, 'importKind') !== 'type' &&
  field(child(node, 'source') ?? node, 'value') === 'solid-js';

/** Whether an `Identifier` reads a binding: no property name, key or the import's own name. */
function isReference(parent: AstNode | undefined, key: string | undefined): boolean {
  if (parent === undefined) return true;
  const computed = field(parent, 'computed') === true;
  if (key === 'property' && parent.type.endsWith('MemberExpression')) return computed;
  if (key === 'key' && field(parent, 'shorthand') !== true) return computed;
  if (key === 'key') return false;
  // A type position naming it (`typeof onMount`) is counted too: the rename would break it.
  return parent.type !== 'ImportSpecifier';
}

interface Found {
  readonly at: number;
  readonly why: string | undefined;
  readonly callee?: AstNode;
}

/** Why one `onMount(cb)` cannot become `onSettled(cb)`, or undefined when it can. */
function whyNot(
  call: AstNode,
  solid: ReadonlySet<string>,
  parents: ReadonlyMap<AstNode, AstNode>,
): string | undefined {
  const args = children(call, 'arguments');
  const callback = args[0];
  if (args.length !== 1 || callback === undefined || !FUNCTIONS.has(callback.type)) {
    return 'its callback is not written inline';
  }
  if (field(callback, 'async') === true || field(callback, 'generator') === true) {
    return 'its callback is async, so it answers a promise';
  }
  let primitive: string | undefined;
  let answers = false;
  walk(callback, ({ node }) => {
    const name = identifier(child(node, 'callee'));
    if (primitive === undefined && node.type === 'CallExpression' && solid.has(name ?? '')) {
      primitive = name;
    }
    if (node.type !== 'ReturnStatement' || child(node, 'argument') === undefined) return;
    let fn = parents.get(node);
    while (fn !== undefined && !FUNCTIONS.has(fn.type)) fn = parents.get(fn);
    if (fn === callback) answers = true;
  });
  if (primitive !== undefined) {
    return `it calls ${primitive} from solid-js, which has no owner to run under in onSettled`;
  }
  if (child(callback, 'body')?.type !== 'BlockStatement' || answers) return ANSWERS;
  return undefined;
}

/** `a, onMount, z` stays in order as `a, onSettled, z` — else the lint's import sorter refuses it. */
function misorder(specifiers: readonly AstNode[], index: number): string | undefined {
  const name = (at: number): string | undefined => {
    const one = specifiers[at];
    return one === undefined ? undefined : importedName(one);
  };
  const before = name(index - 1);
  const after = name(index + 1);
  const to = TO.toLowerCase();
  if (before !== undefined && before.toLowerCase() > to) {
    return `renamed, it would sort before ${before} in its import`;
  }
  if (after !== undefined && after.toLowerCase() < to) {
    return `renamed, it would sort after ${after} in its import`;
  }
  return undefined;
}

const lineOf = (source: string, at: number): number => source.slice(0, at).split('\n').length;

async function migrate(app: CodemodApp, path: string): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined || !source.includes(FROM)) return NOTHING;
  const ast = await parseSource(source, path);
  if (ast === undefined) {
    return {
      changed: [],
      skipped: [{ path, reason: `the file does not parse, so its onMount was not moved: ${HINT}` }],
    };
  }
  const parents = new Map<AstNode, AstNode>();
  const solid = new Set<string>();
  let spec: { node: AstNode; specifiers: readonly AstNode[]; index: number } | undefined;
  walk(ast, ({ node, parent }) => {
    if (parent !== undefined) parents.set(node, parent);
    if (!valueImport(node)) return;
    const specifiers = children(node, 'specifiers');
    specifiers.forEach((one, index) => {
      if (one.type !== 'ImportSpecifier' || field(one, 'importKind') === 'type') return;
      const local = identifier(child(one, 'local'));
      if (local !== undefined) solid.add(local);
      if (importedName(one) === FROM) spec = { node: one, specifiers, index };
    });
  });
  if (spec === undefined) return NOTHING;
  const imported = child(spec.node, 'imported') as AstNode;
  const local = identifier(child(spec.node, 'local')) ?? FROM;
  const aliased = local !== FROM;
  solid.delete(local);

  const found: Found[] = [];
  let taken = false;
  walk(ast, ({ node, parent, key }) => {
    const name = identifier(node);
    const bound = key === 'local' && (parent?.type.startsWith('Import') ?? false);
    if (name === TO && !aliased && (bound || isReference(parent, key))) taken = true;
    if (name !== local || !isReference(parent, key)) return;
    if (parent?.type === 'CallExpression' && key === 'callee') {
      found.push({ at: parent.start, why: whyNot(parent, solid, parents), callee: node });
    } else found.push({ at: node.start, why: 'it is used as a value, not called' });
  });
  const named = (at: number, why: string): CodemodSkip => ({
    path,
    reason: `onMount at line ${lineOf(source, at)}, not moved (${why}): ${HINT}`,
  });
  const fileWhy = taken
    ? `${TO} is already a name in this file`
    : misorder(spec.specifiers, spec.index);
  if (fileWhy !== undefined) return { changed: [], skipped: [named(spec.node.start, fileWhy)] };
  const refused = found.filter((one) => one.why !== undefined);
  if (refused.length > 0) {
    const skipped = refused
      .sort((a, b) => a.at - b.at)
      .map((one) =>
        one.callee === undefined
          ? named(one.at, one.why ?? '')
          : {
              path,
              reason: `onMount(…) at line ${lineOf(source, one.at)}, not moved (${one.why}): ${HINT}`,
            },
      );
    return { changed: [], skipped };
  }
  const edits: TextEdit[] = [{ start: imported.start, end: imported.end, text: TO }];
  if (!aliased) {
    for (const { callee } of found) {
      if (callee !== undefined) edits.push({ start: callee.start, end: callee.end, text: TO });
    }
  }
  await app.write(path, applyEdits(source, edits));
  return { changed: [path], skipped: [] };
}

export const codemod: Codemod = {
  id: 'on-mount',
  since: '32.0.0',
  summary:
    "solid-js onMount becomes Solid 2's onSettled where every call is an inline block that returns nothing; the rest is listed",
  async run(app) {
    const results: CodemodResult[] = [];
    for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
      if (!path.includes('/node_modules/')) results.push(await migrate(app, path));
    }
    return mergeResults(results);
  },
};
