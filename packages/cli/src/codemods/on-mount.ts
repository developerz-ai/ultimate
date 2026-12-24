// major 32: Solid 2 has no `onMount`; `onSettled` runs once the first render settles. Renamed only
// where that is the same program, and any other file is reported and left whole.
//
// The same program: every call an inline, synchronous block that returns nothing and calls no Solid
// primitive (by name, through the namespace or as `?.()`). Left whole besides: a file importing
// onMount twice, and a line the longer name takes past the formatter's width.

import { lineIndex } from '../ts-scan';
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
  lineAround,
  memberName,
  parseSource,
  type TextEdit,
  walk,
} from './filtered-write-chain-ast';
import { type AppFormat, appFormat, fitsWidth } from './solid-2-format';
import { importRenamed } from './solid-2-import-edit';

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

/** The solid-js names a file binds: named imports, and `* as Solid` / default namespaces. */
interface SolidNames {
  readonly named: Set<string>;
  readonly namespaces: Set<string>;
}

/** `onCleanup` or `Solid.onCleanup` when `call` (`?.()` too) calls a solid-js export. */
function solidCallee(call: AstNode, solid: SolidNames): string | undefined {
  const callee = child(call, 'callee');
  const name = identifier(callee);
  if (name !== undefined) return solid.named.has(name) ? name : undefined;
  const space = identifier(child(callee, 'object'));
  const member = memberName(callee);
  if (space === undefined || member === undefined || !solid.namespaces.has(space)) return undefined;
  return `${space}.${member}`;
}

/** Why one `onMount(cb)` cannot become `onSettled(cb)`, or undefined when it can. */
function whyNot(
  call: AstNode,
  solid: SolidNames,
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
    if (primitive === undefined && isCall(node)) primitive = solidCallee(node, solid);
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

async function migrate(app: CodemodApp, path: string, format: AppFormat): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined || !source.includes(FROM)) return NOTHING;
  const ast = await parseSource(source, path);
  if (ast === undefined) {
    return {
      changed: [],
      skipped: [{ path, reason: `the file does not parse, so its onMount was not moved: ${HINT}` }],
    };
  }
  const lineOf = lineIndex(source);
  const parents = new Map<AstNode, AstNode>();
  const solid: SolidNames = { named: new Set(), namespaces: new Set() };
  const specs: {
    node: AstNode;
    statement: AstNode;
    specifiers: readonly AstNode[];
    index: number;
  }[] = [];
  walk(ast, ({ node, parent }) => {
    if (parent !== undefined) parents.set(node, parent);
    if (!valueImport(node)) return;
    const specifiers = children(node, 'specifiers');
    specifiers.forEach((one, index) => {
      const local = identifier(child(one, 'local'));
      if (one.type !== 'ImportSpecifier') {
        if (local !== undefined) solid.namespaces.add(local);
        return;
      }
      if (field(one, 'importKind') === 'type') return;
      if (local !== undefined) solid.named.add(local);
      if (importedName(one) === FROM) specs.push({ node: one, statement: node, specifiers, index });
    });
  });
  const [spec, ...again] = specs;
  if (spec === undefined) return NOTHING;
  const imported = child(spec.node, 'imported') as AstNode;
  const renamed = `${TO}${source.slice(imported.end, spec.node.end)}`;
  const importEdit = importRenamed(source, spec.statement, spec.node, renamed, format);
  const local = identifier(child(spec.node, 'local')) ?? FROM;
  const aliased = local !== FROM;
  solid.named.delete(local);

  const found: Found[] = [];
  let taken = false;
  walk(ast, ({ node, parent, key }) => {
    const name = identifier(node);
    const bound = key === 'local' && (parent?.type.startsWith('Import') ?? false);
    if (name === TO && !aliased && (bound || isReference(parent, key))) taken = true;
    const space = identifier(child(node, 'object'));
    if (memberName(node) === FROM && space !== undefined && solid.namespaces.has(space)) {
      found.push({
        at: node.start,
        why: `it is reached through the solid-js namespace ${space}, which this rename does not follow`,
      });
    }
    if (name !== local || !isReference(parent, key)) return;
    if (parent?.type === 'CallExpression' && key === 'callee') {
      found.push({ at: parent.start, why: whyNot(parent, solid, parents), callee: node });
    } else found.push({ at: node.start, why: 'it is used as a value, not called' });
  });
  /** Why the longer name breaks the line its call stands on, which the formatter would lay out anew. */
  const tooWide = ({ callee }: Found): string | undefined => {
    if (callee === undefined) return undefined;
    const line = lineAround(source, callee.start);
    const head = source.slice(line.start, callee.start);
    return fitsWidth(source.slice(line.start, line.end), format) &&
      !fitsWidth(`${head}${TO}${source.slice(callee.end, line.end)}`, format)
      ? `renamed, its line would pass the formatter's ${format.width} columns`
      : undefined;
  };
  const named = (at: number, why: string): CodemodSkip => ({
    path,
    reason: `onMount at line ${lineOf(at)}, not moved (${why}): ${HINT}`,
  });
  const locals = specs.map((one) => identifier(child(one.node, 'local')) ?? FROM);
  const fileWhy =
    again.length > 0
      ? `${FROM} is imported more than once, as ${locals.join(', ')}`
      : taken
        ? `${TO} is already a name in this file`
        : importEdit === undefined
          ? `renamed, its import would pass the formatter's ${format.width} columns`
          : misorder(spec.specifiers, spec.index);
  if (fileWhy !== undefined || importEdit === undefined) {
    return { changed: [], skipped: [named(spec.node.start, fileWhy ?? '')] };
  }
  const refused = found
    .map((one) => (one.why === undefined && !aliased ? { ...one, why: tooWide(one) } : one))
    .filter((one) => one.why !== undefined);
  if (refused.length > 0) {
    const skipped = refused
      .sort((a, b) => a.at - b.at)
      .map((one) =>
        one.callee === undefined
          ? named(one.at, one.why ?? '')
          : {
              path,
              reason: `onMount(…) at line ${lineOf(one.at)}, not moved (${one.why}): ${HINT}`,
            },
      );
    return { changed: [], skipped };
  }
  const edits: TextEdit[] = [importEdit];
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
  shippedIn: '32.2.0',
  summary:
    "solid-js onMount becomes Solid 2's onSettled where every call is an inline block that returns nothing; the rest is listed",
  async run(app) {
    const format = await appFormat(app);
    const results: CodemodResult[] = [];
    for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
      if (!path.includes('/node_modules/')) results.push(await migrate(app, path, format));
    }
    return mergeResults(results);
  },
};
