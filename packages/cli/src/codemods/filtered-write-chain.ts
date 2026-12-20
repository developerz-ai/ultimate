// Major 32 removed the table handle's `updateWhere`/`deleteWhere`; `.where(f).updateAll(p)` and
// `.where(f).deleteAll()` replace them. Rewritten only where the edit is the same write in the same
// format: `db.<table>`/`tx.<table>`, a filter written as an object literal, one line that still fits
// the app's width. Every other call is listed with why and its chain form; TS2339 names any missed.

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

/**
 * `<x>.<table>.updateWhere(` on masked text — comments and string contents blanked, offsets kept —
 * so blank space between the parts covers a comment, and a call inside a string is never one.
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
  outer: 'another filtered write sits inside it',
  inner: 'it sits inside another filtered write',
  filter: 'the filter is no object literal naming its columns',
  lines: 'it spans more than one line',
  comment: 'a comment sits inside it',
  width: (width: number): string => `its chain form would pass the formatter’s ${width} columns`,
  args: { updateWhere: '(filter, patch[, options])', deleteWhere: '(filter[, options])' },
  parse: 'the file does not parse',
} as const;

/** `db.posts`, `tx.posts`, `ctx.db.posts`: a plain member chain ending in a handle, then a table. */
function onHandle(receiver: AstNode | undefined): boolean {
  if (receiver?.type !== 'MemberExpression' || memberName(receiver) === undefined) return false;
  const handle = child(receiver, 'object');
  return HANDLES.has(identifier(handle) ?? memberName(handle) ?? '');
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
}

function judge(source: string, site: Site, comments: readonly AstNode[], width: number): Verdict {
  const { call, verb, property } = site;
  const callee = child(call, 'callee');
  if (call.type !== 'CallExpression' || callee?.type !== 'MemberExpression') {
    return { why: WHY.receiver };
  }
  if (!onHandle(child(callee, 'object'))) return { why: WHY.receiver };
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
  const tail = rest.length === 0 ? '' : source.slice(rest[0]?.start, rest.at(-1)?.end);
  const terminal = verb === 'updateWhere' ? 'updateAll' : 'deleteAll';
  const text = `where(${source.slice(filter.start, filter.end)}).${terminal}(${tail})`;
  const line = lineAround(source, call.start);
  const grown = line.end - line.start + text.length - (call.end - property.start);
  if (grown > width) return { why: WHY.width(width) };
  return { edit: { start: property.start, end: call.end, text } };
}

/** Every `<x>.<y>.updateWhere(…)` / `deleteWhere(…)` call in the tree, judged. */
function verdicts(source: string, ast: AstNode, width: number): Map<number, Verdict> {
  const sites: Site[] = [];
  walk(ast, ({ node }) => {
    if (!isCall(node)) return;
    const callee = child(node, 'callee');
    const verb = memberName(callee);
    const property = child(callee, 'property');
    const receiver = child(callee, 'object');
    const chained =
      receiver?.type === 'MemberExpression' || receiver?.type === 'OptionalMemberExpression';
    if (isVerb(verb) && property !== undefined && chained)
      sites.push({ call: node, verb, property });
  });
  const comments = ((): readonly AstNode[] => {
    const list = field(ast, 'comments');
    return Array.isArray(list) ? list.filter(isNode) : [];
  })();
  const within = (inner: Site, outer: Site): boolean =>
    inner !== outer && inner.call.start >= outer.call.start && inner.call.end <= outer.call.end;
  const judged = new Map<number, Verdict>();
  for (const site of sites) {
    const nested = sites.some((other) => within(other, site))
      ? WHY.outer
      : sites.some((other) => within(site, other))
        ? WHY.inner
        : undefined;
    const verdict = judge(source, site, comments, width);
    // A receiver that is no handle says so first: nesting is only why a HANDLE call was left.
    judged.set(
      site.property.start,
      nested !== undefined && 'edit' in verdict ? { why: nested } : verdict,
    );
  }
  return judged;
}

/** One notice per call left as written, in source order; `whyAt` says why, by the verb's offset. */
function notices(
  source: string,
  path: string,
  whyAt: (offset: number) => string | undefined,
): readonly CodemodSkip[] {
  const lineAt = lineIndex(source);
  const left: CodemodSkip[] = [];
  for (const match of maskLiterals(source).matchAll(CALL)) {
    const [whole, receiver, operator, verb] = match as unknown as [string, string, string, Verb];
    const why = whyAt(match.index + whole.lastIndexOf(verb));
    if (why === undefined) continue;
    const table = receiver.replace(/\s+/g, '');
    left.push({
      path,
      reason: `${table}${operator}${verb}(…) at line ${lineAt(match.index)}, not rewritten (${why}): a database() table handle has no ${verb} from 32.0.0 — write ${table}${operator}${CHAIN[verb].slice(1)}, options only where the call passed them, and guard a filter value that can be undefined (X_WRITE_UNFILTERED); a Repo of your own keeps its ${verb}. A call this list misses is TS2339 in x verify's typecheck`,
    });
  }
  return left;
}

async function migrate(app: CodemodApp, path: string, width: number): Promise<CodemodResult> {
  const source = (await app.read(path)) ?? '';
  if (!source.includes('Where')) return { changed: [], skipped: [] };
  const ast = await parseSource(source, path);
  if (ast === undefined)
    return { changed: [], skipped: [...notices(source, path, () => WHY.parse)] };
  const judged = verdicts(source, ast, width);
  const edits = [...judged.values()].flatMap((verdict) =>
    'edit' in verdict ? [verdict.edit] : [],
  );
  // Each rewrite stays on its line, so a notice's line number is the same in either text.
  const skipped = notices(source, path, (offset) => {
    const verdict = judged.get(offset);
    return verdict === undefined || 'why' in verdict ? (verdict?.why ?? WHY.receiver) : undefined;
  });
  if (edits.length === 0) return { changed: [], skipped: [...skipped] };
  await app.write(path, applyEdits(source, edits));
  return { changed: [path], skipped: [...skipped] };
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
  summary:
    'db.<table>.updateWhere({…}, patch) / deleteWhere({…}) become .where({…}).updateAll(patch) / .deleteAll(); every other call is listed with its chain form',
  run,
};
