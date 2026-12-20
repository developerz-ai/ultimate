// major 32: a bare `.all()` refuses `X_ENTITY_ALL_TRUNCATED` past 50 rows. A page read — a `db.`/
// `tx.` chain on a framework handle (`table-handle.ts`) with `.orderBy()`, returned by a named
// function — gains `.limit(50)`, the page 31.x answered. Any other unbounded read may mean every
// row (`.inBatches`), which only its author knows: reported with the fix, never edited.

import { lineIndex } from '../ts-scan';
import type { Codemod, CodemodApp, CodemodResult, CodemodSkip } from './codemod';
import {
  type AstNode,
  appLineWidth,
  applyEdits,
  child,
  children,
  field,
  identifier,
  isCall,
  isNode,
  lineAround,
  memberName,
  parseSource,
  type TextEdit,
  walk,
} from './filtered-write-chain-ast';
import { isFrameworkHandle } from './table-handle';

/** 32.0.0's `DEFAULT_PAGE_SIZE`: what a bare `.all()` answered, and the bound its refusal names. */
const PAGE = 50;
const BOUND = `.limit(${PAGE})`;
/** The `repo-unbounded` guard's own sets: the handle names, and a call that already bounds. */
const HANDLES = new Set(['db', 'tx']);
const BOUNDS = new Set(['limit', 'page', 'keyset', 'one']);
const WHY_EXEMPT = /\/\/\s*why:/;

const WHY = {
  unordered: 'it names no .orderBy(), so it reads as every row rather than one page',
  unreturned: 'its rows are not what a named function answers',
  argument: 'a function argument in it is laid out by the formatter, not this edit',
  comment: 'a comment sits inside it',
  receiver:
    'its db/tx is not one this file imports from its db package or takes from a .transaction() callback, so it may be a client of the app’s own',
  width: (width: number): string => `bounded, it would pass the formatter’s ${width} columns`,
} as const;

interface Link {
  readonly name: string;
  readonly call: AstNode | undefined;
  readonly node: AstNode;
}

/** The chain `.all` hangs off, nearest link first: `orderBy()`, `where()`, `posts`, `db`. */
function chainOf(object: AstNode | undefined): readonly Link[] {
  const links: Link[] = [];
  for (let node = object; node !== undefined; ) {
    if (isCall(node)) {
      const callee = child(node, 'callee');
      const name = memberName(callee);
      if (name === undefined) break;
      links.push({ name, call: node, node });
      node = child(callee, 'object');
    } else if (memberName(node) !== undefined) {
      links.push({ name: memberName(node) ?? '', call: undefined, node });
      node = child(node, 'object');
    } else {
      const name = identifier(node);
      if (name !== undefined) links.push({ name, call: undefined, node });
      break;
    }
  }
  return links;
}

const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);

/** Whether `read` is what a named function answers: `return <read>`, or an arrow's body. */
function answered(read: AstNode, parents: ReadonlyMap<AstNode, AstNode>): boolean {
  let node = read;
  let parent = parents.get(node);
  while (parent?.type === 'AwaitExpression') {
    node = parent;
    parent = parents.get(node);
  }
  let fn: AstNode | undefined;
  if (parent?.type === 'ArrowFunctionExpression' && child(parent, 'body') === node) fn = parent;
  else if (parent?.type === 'ReturnStatement') {
    fn = parents.get(parent);
    while (fn !== undefined && !FUNCTIONS.has(fn.type)) fn = parents.get(fn);
  }
  if (fn === undefined) return false;
  if (fn.type === 'FunctionDeclaration') return true;
  const holder = parents.get(fn);
  return holder?.type === 'VariableDeclarator' && child(holder, 'init') === fn;
}

const hasFunctionArgument = (links: readonly Link[]): boolean =>
  links.some((link) =>
    children(link.call, 'arguments').some((arg) => {
      let found = false;
      walk(arg, ({ node }) => {
        if (FUNCTIONS.has(node.type) || node.type === 'ObjectMethod') found = true;
      });
      return found;
    }),
  );

interface Read {
  readonly handle: string;
  readonly at: number;
  readonly verdict: { readonly edit: TextEdit } | { readonly why: string };
}

function readsOf(source: string, ast: AstNode, width: number): readonly Read[] {
  const parents = new Map<AstNode, AstNode>();
  const terminals: AstNode[] = [];
  walk(ast, ({ node, parent }) => {
    if (parent !== undefined) parents.set(node, parent);
    if (isCall(node) && memberName(child(node, 'callee')) === 'all') {
      if (children(node, 'arguments').length === 0) terminals.push(node);
    }
  });
  const comments = ((): readonly AstNode[] => {
    const list = field(ast, 'comments');
    return Array.isArray(list) ? list.filter(isNode) : [];
  })();
  const lines = source.split('\n');
  const lineOf = lineIndex(source);
  const reads: Read[] = [];
  for (const call of terminals) {
    const object = child(child(call, 'callee'), 'object');
    const links = chainOf(object);
    const at = links.findIndex((link) => link.call === undefined && HANDLES.has(link.name));
    const table = links[at - 1];
    const root = links[at];
    if (object === undefined || root === undefined || table === undefined || table.call) continue;
    if (links.some((link) => link.call !== undefined && BOUNDS.has(link.name))) continue;
    const first = links.at(-1)?.node.start ?? root.node.start;
    const line = lineOf(first);
    if (WHY_EXEMPT.test(lines[line - 1] ?? '') || WHY_EXEMPT.test(lines[line - 2] ?? '')) continue;
    const handle = `${root.name}.${table.name}`;
    const said = (why: string): Read => ({ handle, at: first, verdict: { why } });
    if (!links.some((link) => link.call !== undefined && link.name === 'orderBy')) {
      reads.push(said(WHY.unordered));
    } else if (!answered(call, parents)) reads.push(said(WHY.unreturned));
    else if (hasFunctionArgument(links)) reads.push(said(WHY.argument));
    else if (comments.some((c) => c.start >= first && c.end <= call.end)) {
      reads.push(said(WHY.comment));
    } else if (!isFrameworkHandle(root.node, parents)) reads.push(said(WHY.receiver));
    else {
      // `.all` on its own line: the bound is a line of its own above it, at the same indent.
      const dotLine = lineAround(source, object.end);
      const allAt = source.indexOf('all', object.end);
      if (allAt > dotLine.end) {
        const allLine = lineAround(source, allAt);
        const indent = /^\s*/.exec(source.slice(allLine.start, allLine.end))?.[0] ?? '';
        reads.push({
          handle,
          at: first,
          verdict: { edit: edit(object.end, `\n${indent}${BOUND}`) },
        });
      } else if (dotLine.end - dotLine.start + BOUND.length > width) {
        reads.push(said(WHY.width(width)));
      } else reads.push({ handle, at: first, verdict: { edit: edit(object.end, BOUND) } });
    }
  }
  return reads.sort((a, b) => a.at - b.at);
}

const edit = (at: number, text: string): TextEdit => ({ start: at, end: at, text });

const notice = (read: Read, line: number, why: string): string =>
  `${read.handle}….all() at line ${line}, not bounded (${why}): from 32.0.0 a bare .all() refuses X_ENTITY_ALL_TRUNCATED once more than its first ${PAGE} rows match — write .inBatches(1000) to visit every row, or .limit(n) before .all() for the one page meant; a // why: naming the bound on the chain's first line exempts it from the repo-unbounded guard`;

const UNPARSED =
  'the file does not parse, so no .all() in it was bounded: give each db.<table>/tx.<table> chain ending in .all() a .limit(n), or .inBatches(1000) to visit every row (X_ENTITY_ALL_TRUNCATED)';

async function migrate(app: CodemodApp, path: string, width: number): Promise<CodemodResult> {
  const source = (await app.read(path)) ?? '';
  if (!source.includes('all')) return { changed: [], skipped: [] };
  const ast = await parseSource(source, path);
  if (ast === undefined) {
    const unbounded = /\.\s*all\s*\(\s*\)/.test(source);
    return { changed: [], skipped: unbounded ? [{ path, reason: UNPARSED }] : [] };
  }
  const reads = readsOf(source, ast, width);
  const edits = reads.flatMap((read) => ('edit' in read.verdict ? [read.verdict.edit] : []));
  // A line the edits insert above a read moves it down: the notice names the file as written back.
  // Reads and inserted lines are both in source order, so one pass counts the lines above each.
  const breaks = edits
    .flatMap((one) => (one.text.startsWith('\n') ? [one.start] : []))
    .sort((a, b) => a - b);
  const lineOf = lineIndex(source);
  const skipped: CodemodSkip[] = [];
  let above = 0;
  for (const read of reads) {
    while (above < breaks.length && (breaks[above] ?? 0) < read.at) above += 1;
    if ('why' in read.verdict) {
      skipped.push({ path, reason: notice(read, lineOf(read.at) + above, read.verdict.why) });
    }
  }
  if (edits.length === 0) return { changed: [], skipped };
  await app.write(path, applyEdits(source, edits));
  return { changed: [path], skipped };
}

export const codemod: Codemod = {
  id: 'all-bounded',
  since: '32.0.0',
  shippedIn: '32.1.2',
  summary:
    'a returned, ordered db.<table>…all() with no bound gains .limit(50), the page it answered; every other unbounded .all() is listed with .inBatches / .limit',
  async run(app) {
    const width = await appLineWidth(app);
    const changed: string[] = [];
    const skipped: CodemodSkip[] = [];
    for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
      if (path.includes('node_modules/') || path.includes('.test.')) continue;
      const result = await migrate(app, path, width);
      changed.push(...result.changed);
      skipped.push(...result.skipped);
    }
    return { changed, skipped };
  },
};
