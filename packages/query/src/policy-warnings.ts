// Single responsibility: what a read SAYS about a policy it could not apply as written, once per
// fact and process, with the edit that makes it apply. Said, not refused: a refusal of a read that
// answered until now waits for a major. `policy-gate.ts` and `source.ts` decide; this only tells.

import {
  failureFields,
  isUltimateError,
  logger,
  renderFixLiteral,
  reportError,
  systemClock,
} from '@ultimat3/core';
import { scopedFix } from '@ultimat3/policy';
import type { QueryPolicy, QuerySurface } from './policy-gate';
import type { AnyQuery } from './query';

/** The log messages this writes: a subscriber matches `log.record`'s `message` against one. */
export const ROW_RULE_UNASKED = 'query.policy.row_unasked';
export const SCOPE_NODES_UNREAD = 'query.policy.scope_unread';
export const ROW_COLUMN_UNSELECTED = 'query.policy.column_unselected';
export const LIVE_SCOPE_AFTER_CUT = 'query.policy.live_scope_after_cut';
export const ROW_RULE_THREW = 'query.policy.rule_threw';

/** The most a line says of one query: a rule may compute the column it reads, out of the row. */
const MAX_DETAILS = 20;
/**
 * What was said already, per line and query. Both are the app's own declarations, so no row decides
 * how long this gets, and what one query filled leaves every other line and query to be said.
 */
const said = new Map<string, Set<string>>();

/** Test seam: every fact is said again. */
export const resetPolicyWarnings = (): void => {
  said.clear();
  leftOut.clear();
};

const isNews = (line: string, query: string, detail = ''): boolean => {
  const key = `${line} ${query}`;
  const details = said.get(key) ?? new Set<string>();
  if (details.has(detail) || details.size >= MAX_DETAILS) return false;
  said.set(key, details.add(detail));
  return true;
};

/**
 * A rule read `row` on the admission of `target`, and this read never hands it one. A live read and
 * a `scoped()` rule are asked per row; any other read is narrowed by its `sql` alone.
 */
export function warnRowRuleUnasked(target: AnyQuery, policy: QueryPolicy): void {
  if (target.isLive || policy.scope !== undefined) return;
  if (!isNews(ROW_RULE_UNASKED, target.name)) return;
  const file = target.download === true;
  logger.warn(ROW_RULE_UNASKED, {
    query: target.name,
    rule: policy.label,
    cause: file
      ? `the policy of query "${target.name}" reads row, and a download has none to hand it: the rule was asked once, with row: null, and what it says about a row was never asked`
      : `the policy of query "${target.name}" reads row, and a read that is neither live nor scoped never hands it one: the rule was asked once, with row: null, and every row its sql returned is served`,
    fix: file
      ? `policy: can('<permission>', ({ actor, input }) => …)   # in query "${target.name}": decide on the input, and load the row under ctx.actor inside download.handle`
      : `${scopedFix(policy)}   # in query "${target.name}", scoped and actorHas from @ultimat3/policy: the rule is then asked per row, and [] (every row) is for whoever may see all — or filter in sql and give this query a rule that does not read row`,
  });
}

/** A scope with a `via` hop was handed to a provider that never read `window.nodes`. */
export function warnScopeUnread(query: string, relation: string): void {
  if (!isNews(SCOPE_NODES_UNREAD, query)) return;
  logger.warn(SCOPE_NODES_UNREAD, {
    query,
    cause: `the scope of query "${query}" has a via hop, which only the statement can answer, and the function it hands to from() never read window.nodes: its rows are not narrowed by that scope`,
    fix: `sql: () => from(${renderFixLiteral(relation, '<table>')}, (window) => (window.nodes ?? []).reduce((chain, node) => chain.andWhereNode(node), <the chain>).all())   # in query "${query}": <the chain> is the repository call it already makes, its where, order and limit`,
  });
}

/**
 * A subscriber's scope left out rows of a live window that its `.limit()` had cut. The window is shared,
 * so it is cut before any scope, and over HTTP the scope comes first: that subscriber may be shown fewer
 * rows than the same read answers.
 */
export function warnScopeAfterCut(query: string, policy: QueryPolicy, limit: number): void {
  if (!isNews(LIVE_SCOPE_AFTER_CUT, query)) return;
  logger.warn(LIVE_SCOPE_AFTER_CUT, {
    query,
    rule: policy.label,
    limit,
    cause: `query "${query}" is live and its policy is scoped: one window of ${limit} rows is read for every subscriber, and each is shown the rows of it their scope admits, so one whose rows come after those ${limit} is shown fewer than the same read answers over HTTP`,
    fix: `sql: ({ ownerId }) => <the chain>.where({ ownerId })   # in query "${query}": take the column its scope compares from the input, and refuse another reader's in its policy: each then has a window of their own — or read it paged: ${query}.page(input, { first })`,
  });
}

/** A rule read a column of a row that carries none, and decided on `undefined`. */
export function warnColumnUnselected(query: string, rule: string, column: string): void {
  if (!isNews(ROW_COLUMN_UNSELECTED, query, column)) return;
  logger.warn(ROW_COLUMN_UNSELECTED, {
    query,
    rule,
    column,
    cause: `the policy of query "${query}" reads row.${column}, and the rows its sql returns carry no such column: the rule decided on undefined, which admits every row where it asks row.${column} !== …`,
    fix: `select({ ${renderFixLiteral(column, '<column>')}: true })   # in the sql of query "${query}", beside the columns it selects — or a rule that does not read row.${column}`,
  });
}

/** The code of an error, or the class of one that has none. */
const kindOf = (error: unknown): string => {
  if (isUltimateError(error)) return error.code;
  return error instanceof Error ? error.name : typeof error;
};

/** How long a rule that goes on throwing is counted before it is said again. */
const SAY_AGAIN_MS = 10 * 60_000;

/** Rows left out since the line was last written, by query, rule and code or class. */
const leftOut = new Map<string, { said: number; rows: number }>();

/** Every other kind a query's rules throw, counted as one once `MAX_DETAILS` are told apart. */
const ANY_OTHER = 'any other';

/** The `id` of a row, where it has one and says it: a column may be computed, and throw as the rule did. */
const nameOf = (row: object): { readonly row?: string } => {
  try {
    const id: unknown = Reflect.get(row, 'id');
    return typeof id === 'string' || typeof id === 'number' ? { row: String(id) } : {};
  } catch {
    return {};
  }
};

/**
 * A rule threw on one row, which was left out: reported per query, rule and code or class, for the
 * row it is met on first, and again while it goes on, with how many were left out since. Never by the
 * message, which may name the row: a table of them is one report.
 */
export function reportRowRuleThrew(
  query: string,
  rule: string,
  met: { readonly row: object; readonly error: unknown; readonly surface: QuerySurface },
  nowMs: number = systemClock.monotonic(),
): void {
  const kind = `${rule} ${kindOf(met.error)}`;
  const known = leftOut.has(`${query} ${kind}`) || isNews(ROW_RULE_THREW, query, kind);
  const key = `${query} ${known ? kind : ANY_OTHER}`;
  const count = leftOut.get(key) ?? { said: -Infinity, rows: 0 };
  leftOut.set(key, count);
  count.rows += 1;
  if (nowMs - count.said < SAY_AGAIN_MS) return;
  const { rows } = count;
  leftOut.set(key, { said: nowMs, rows: 0 });
  logger.error(ROW_RULE_THREW, {
    query,
    rule,
    rows,
    ...nameOf(met.row),
    ...failureFields(met.error),
  });
  const source = met.surface === 'live' ? 'realtime' : 'http';
  reportError(met.error, { source, scope: { operation: `query.${query}` } });
}
