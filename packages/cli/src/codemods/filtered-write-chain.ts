// Major 32 removed `updateWhere`/`deleteWhere`: `.where(f).updateAll(p)` / `.deleteAll()` replace
// them, rewritten only where the edit is the same write in the same format — a framework handle
// (`table-handle.ts`), an object-literal filter, one line within the app's width. Every other call
// is listed with why and its chain form; TS2339 names any missed.

import { maskLiterals } from '@ultimat3/core';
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

/**
 * `<x>.<table>.updateWhere(` on masked text — comments and string contents blanked, offsets kept —
 * so blank space between the parts covers a comment, and a call inside a string is never one. Only
 * for a file that does not parse: a parsed file's notices come from its tree.
 */
const CALL =
  /(?<![\w$])([A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)+?)\s*(\??\.)\s*(updateWhere|deleteWhere)\s*\(/g;

const CHAIN = {
  updateWhere: '.where(filter).updateAll(patch, options)',
  deleteWhere: '.where(filter).deleteAll(options)',
} as const;
type Verb = keyof typeof CHAIN;
const isVerb = (name: string | undefined): name is Verb =>
  name === 'updateWhere' || name === 'deleteWhere';

/** The handle names the `repo-unbounded` guard trusts as a `database()` handle, and no other. */
const HANDLES = new Set(['db', 'tx']);

/** What one call became: its rewrite, or why it stays the author's. Keyed by the verb's offset. */
type Verdict = { readonly edit: TextEdit } | { readonly why: string };

const WHY = {
  receiver: 'the receiver is no db.<table> or tx.<table>',
  unverified:
    'its db/tx is not one this file imports from its db package or takes from a .transaction() callback',
  optional: 'it is an optional call',
  parts: 'a parenthesis or type argument sits between its parts',
  outer: 'another filtered write sits inside it',
  inner: 'it sits inside another filtered write',
  filter: 'the filter is no object literal naming its columns',
  lines: 'it spans more than one line',
  comment: 'a comment sits inside it',
  width: (width: number): string => `its chain form would pass the formatter’s ${width} columns`,
  args: { updateWhere: '(filter, patch[, options])', deleteWhere: '(filter[, options])' },
  parse: 'the file does not parse',
} as const;

/** `db.posts`, `tx.posts`: a handle identifier, then a table; the handle, or undefined. */
function handleOf(receiver: AstNode | undefined): AstNode | undefined {
  if (receiver?.type !== 'MemberExpression' || memberName(receiver) === undefined) return undefined;
  const handle = child(receiver, 'object');
  return HANDLES.has(identifier(handle) ?? '') ? handle : undefined;
}

/** A filter the chain's `.where()` takes as written: `{ a, b: x }`, no spread, not empty. */
const literalFilter = (filter: AstNode | undefined): boolean =>
  filter?.type === 'ObjectExpression' &&
  children(filter, 'properties').length > 0 &&
  children(filter, 'properties').every((property) => property.type === 'ObjectProperty');

interface Site {
  readonly call: AstNode;
  readonly verb: Verb;
  readonly property: AstNode;
  readonly receiver: AstNode;
}

interface Context {
  readonly source: string;
  readonly comments: readonly AstNode[];
  readonly parents: ReadonlyMap<AstNode, AstNode>;
  readonly width: number;
}

function judge(site: Site, { source, comments, parents, width }: Context): Verdict {
  const { call, verb, property } = site;
  const callee = child(call, 'callee');
  if (callee?.type !== 'MemberExpression') return { why: WHY.receiver };
  const handle = handleOf(child(callee, 'object'));
  if (handle === undefined) return { why: WHY.receiver };
  if (call.type !== 'CallExpression') return { why: WHY.optional };
  const args = children(call, 'arguments');
  const arity = verb === 'updateWhere' ? [2, 3] : [1, 2];
  if (!arity.includes(args.length) || args.some((arg) => arg.type === 'SpreadElement')) {
    return { why: `it is not called as ${WHY.args[verb]}` };
  }
  const [filter, ...rest] = args as [AstNode, ...AstNode[]];
  if (!literalFilter(filter)) return { why: WHY.filter };
  if (source.slice(call.start, call.end).includes('\n')) return { why: WHY.lines };
  if (comments.some((comment) => comment.start >= call.start && comment.end <= call.end)) {
    return { why: WHY.comment };
  }
  // Only `verb(` between the name and the filter: a `)` closing a parenthesised callee, a `<T>`
  // or a `(` opening a parenthesised filter would be cut by the edit's span.
  if (!/^\s*\(\s*$/.test(source.slice(property.end, filter.start))) return { why: WHY.parts };
  if (!isFrameworkHandle(handle, parents)) return { why: WHY.unverified };
  // The rest as written, from the filter's end to the call's `)`: every argument's own parentheses.
  const tail =
    rest.length === 0
      ? ''
      : source
          .slice(filter.end, call.end - 1)
          .replace(/^\s*,\s*/, '')
          .replace(/\s*,?\s*$/, '');
  const terminal = verb === 'updateWhere' ? 'updateAll' : 'deleteAll';
  const text = `where(${source.slice(filter.start, filter.end)}).${terminal}(${tail})`;
  const line = lineAround(source, call.start);
  const grown = line.end - line.start + text.length - (call.end - property.start);
  if (grown > width) return { why: WHY.width(width) };
  return { edit: { start: property.start, end: call.end, text } };
}

/**
 * Which sites hold another and which sit inside one, in one ordered pass: sorted by start (the
 * outer first on a tie), a stack holds the open spans, so the top that still covers a site is it.
 */
function nesting(sites: readonly Site[]): Map<Site, string> {
  const ordered = [...sites].sort((a, b) => a.call.start - b.call.start || b.call.end - a.call.end);
  const open: Site[] = [];
  const nested = new Map<Site, string>();
  for (const site of ordered) {
    while (open.length > 0 && (open.at(-1)?.call.end ?? 0) < site.call.end) open.pop();
    const outer = open.at(-1);
    if (outer !== undefined) {
      nested.set(site, WHY.inner);
      nested.set(outer, WHY.outer);
    }
    open.push(site);
  }
  return nested;
}

/** Every `<x>.<y>.updateWhere(…)` / `deleteWhere(…)` call in the tree, judged, in source order. */
function verdicts(source: string, ast: AstNode, width: number): [Site, Verdict][] {
  const sites: Site[] = [];
  const parents = new Map<AstNode, AstNode>();
  walk(ast, ({ node, parent }) => {
    if (parent !== undefined) parents.set(node, parent);
    if (!isCall(node)) return;
    const callee = child(node, 'callee');
    const verb = memberName(callee);
    const property = child(callee, 'property');
    const receiver = child(callee, 'object');
    const chained =
      receiver?.type === 'MemberExpression' || receiver?.type === 'OptionalMemberExpression';
    if (isVerb(verb) && property !== undefined && receiver !== undefined && chained) {
      sites.push({ call: node, verb, property, receiver });
    }
  });
  const list = field(ast, 'comments');
  const comments = Array.isArray(list) ? list.filter(isNode) : [];
  const nested = nesting(sites);
  const context: Context = { source, comments, parents, width };
  return sites
    .map((site): [Site, Verdict] => {
      const verdict = judge(site, context);
      const inner = nested.get(site);
      // A receiver that is no handle says so first: nesting is only why a HANDLE call was left.
      return [site, inner !== undefined && 'edit' in verdict ? { why: inner } : verdict];
    })
    .sort(([a], [b]) => a.receiver.start - b.receiver.start || a.property.start - b.property.start);
}

const reason = (table: string, operator: string, verb: Verb, line: number, why: string): string =>
  `${table}${operator}${verb}(…) at line ${line}, not rewritten (${why}): a database() table handle has no ${verb} from 32.0.0 — write ${table}${operator}${CHAIN[verb].slice(1)}, options only where the call passed them, and guard a filter value that can be undefined (X_WRITE_UNFILTERED); a Repo of your own keeps its ${verb}. A call this list misses is TS2339 in x verify's typecheck`;

/** A file that does not parse: every call the masked text shows, each with the parse as why. */
function unparsedNotices(source: string, path: string): readonly CodemodSkip[] {
  const lineAt = lineIndex(source);
  return [...maskLiterals(source).matchAll(CALL)].map((match) => {
    const [, receiver, operator, verb] = match as unknown as [string, string, string, Verb];
    const table = receiver.replace(/\s+/g, '');
    return { path, reason: reason(table, operator, verb, lineAt(match.index), WHY.parse) };
  });
}

async function migrate(app: CodemodApp, path: string, width: number): Promise<CodemodResult> {
  const source = (await app.read(path)) ?? '';
  if (!source.includes('Where')) return { changed: [], skipped: [] };
  const ast = await parseSource(source, path);
  if (ast === undefined) return { changed: [], skipped: [...unparsedNotices(source, path)] };
  const judged = verdicts(source, ast, width);
  const lineAt = lineIndex(source);
  const masked = maskLiterals(source);
  const edits: TextEdit[] = [];
  const skipped: CodemodSkip[] = [];
  // Each rewrite stays on its line, so a notice's line number is the same in either text.
  for (const [site, verdict] of judged) {
    if ('edit' in verdict) {
      edits.push(verdict.edit);
      continue;
    }
    const callee = child(site.call, 'callee');
    const operator = callee !== undefined && field(callee, 'optional') === true ? '?.' : '.';
    const table = masked.slice(site.receiver.start, site.receiver.end).replace(/\s+/g, '');
    const line = lineAt(site.receiver.start);
    skipped.push({ path, reason: reason(table, operator, site.verb, line, verdict.why) });
  }
  if (edits.length === 0) return { changed: [], skipped };
  await app.write(path, applyEdits(source, edits));
  return { changed: [path], skipped };
}

async function run(app: CodemodApp): Promise<CodemodResult> {
  const width = await appLineWidth(app);
  const changed: string[] = [];
  const skipped: CodemodSkip[] = [];
  for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
    if (path.includes('node_modules/')) continue;
    const result = await migrate(app, path, width);
    changed.push(...result.changed);
    skipped.push(...result.skipped);
  }
  return { changed, skipped };
}

export const codemod: Codemod = {
  id: 'filtered-write-chain',
  since: '32.0.0',
  shippedIn: '32.2.0',
  summary:
    'db.<table>.updateWhere({…}, patch) / deleteWhere({…}) become .where({…}).updateAll(patch) / .deleteAll(); every other call is listed with its chain form',
  run,
};
