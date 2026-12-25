/**
 * The single point of contact with @ultimat3/policy, through `guardPrimitive` — the one gate
 * `@ultimat3/action` runs too. A live query evaluates its policy **per subscriber**: this gate is
 * called on every fanout decision and its result is never cached.
 */

import type { Actor, Ctx } from '@ultimat3/core';
import type { GuardSubject, Policy, PrimitiveSurface } from '@ultimat3/policy';
import { guardPrimitive } from '@ultimat3/policy';
import { QueryDeniedError } from './errors';
import { reportRowRuleThrew, warnColumnUnselected } from './policy-warnings';
import { isAboutRow, type RowTally } from './row-tally';

/** Policies are opaque here: we evaluate them, we never introspect their rules. */
export type QueryPolicy = Policy<unknown>;

/**
 * Where a read came from. `'mcp'` is an agent's tool call: it spends a declared `rateLimit:` and,
 * since v31, is judged on policy's `mcp` surface exactly as an MCP action is.
 */
export type QuerySurface = PrimitiveSurface<'query'>;

export interface QuerySubject {
  readonly actor: Actor | null;
  readonly input: unknown;
  /** The loaded row a row-level rule decides about — never folded into `input`. */
  readonly row?: unknown;
  readonly ctx: Ctx;
  readonly query: string;
}

export function guardQuery(
  policy: QueryPolicy,
  subject: QuerySubject,
  surface: QuerySurface,
): void {
  const { query: name, ...rest } = subject;
  guard(policy, { stage: 'input', name, ...rest }, surface);
}

/** Read off any value by the runtime itself (`await row`, `JSON.stringify(row)`), never by a rule. */
const PROBED: ReadonlySet<string> = new Set(['then', 'toJSON']);

/**
 * `row` as the rule is handed it: the same row, and a read of a column it does not carry is said once
 * per query and column (`warnColumnUnselected`). A plain row alone: a class instance may hold private
 * fields, which only the instance itself can be asked for. `'hidden' in row` asks first, and is no read.
 */
function askedOf(query: string, policy: QueryPolicy, row: unknown): unknown {
  if (typeof row !== 'object' || row === null) return row;
  const kind: unknown = Object.getPrototypeOf(row);
  if (kind !== Object.prototype && kind !== null) return row;
  return new Proxy(row, {
    get(target, column) {
      if (typeof column === 'string' && !(column in target) && !PROBED.has(column)) {
        warnColumnUnselected(query, policy.label, column);
      }
      return Reflect.get(target, column);
    },
  });
}

/**
 * `guardQuery` for a read about to be built: the same decision, made with no row, and whether the
 * rule READ that missing row. `false` is a proof, not a guess: a policy is pure, so what it decided
 * without the row it decides about every row, and no row has to be asked about.
 */
export function guardQueryReadsRow(
  policy: QueryPolicy,
  subject: Omit<QuerySubject, 'row'>,
  surface: QuerySurface,
): boolean {
  let readsRow = false;
  const { query: name, ...rest } = subject;
  const onRowRead = (): void => {
    readsRow = true;
  };
  guard(policy, { stage: 'input', name, ...rest, onRowRead }, surface);
  return readsRow;
}

/**
 * The rule over ONE row a scoped or a live read returned, or a live window delivers — the authority a
 * composed scope only narrows. A refusal here is answered by dropping the row, never by refusing the
 * read: the caller was admitted, and this row is the one thing they may not see.
 *
 * A rule that THROWS an error about the row (`isAboutRow`) did not say yes to it: that row is
 * dropped, the others are served, and the error is reported (`reportRowRuleThrew`). One row somebody wrote (an
 * author gone, a price in another currency) is no reason to refuse everybody the list it is in. Any
 * other error is raised: it is true of every row, or of none. `tally` hears what the rule did, for a
 * caller that reads several rows: only it can tell a rule that fails from a row that is broken.
 */
export function queryRowAdmitted(
  policy: QueryPolicy,
  subject: QuerySubject & { readonly row: object },
  surface: QuerySurface,
  tally?: RowTally,
): boolean {
  const { query: name, ...rest } = subject;
  const admits = (row: unknown): boolean => {
    const refused = guardPrimitive(
      'query',
      policy,
      { stage: 'input', name, ...rest, row },
      surface,
    );
    tally?.answered(refused === undefined);
    return refused === undefined;
  };
  try {
    return admits(askedOf(name, policy, subject.row));
  } catch {
    // Perhaps thrown by what `askedOf` hands over (`structuredClone` takes no proxy), so the row
    // itself is asked before anything is said about it.
  }
  try {
    return admits(subject.row);
  } catch (error) {
    if (!isAboutRow(error)) throw error;
    tally?.threw(error);
    reportRowRuleThrew(name, policy.label, { row: subject.row, error, surface });
    return false;
  }
}

/** The actor-only half, BEFORE the input parse: refused is 403/401, never `X_INPUT_INVALID`. */
export function guardQueryBeforeInput(
  policy: QueryPolicy,
  subject: Omit<QuerySubject, 'input' | 'row'>,
  surface: QuerySurface,
): void {
  guard(
    policy,
    { stage: 'actor', name: subject.query, actor: subject.actor, ctx: subject.ctx },
    surface,
  );
}

function guard(policy: QueryPolicy, subject: GuardSubject, surface: QuerySurface): void {
  const refused = guardPrimitive('query', policy, subject, surface);
  if (refused !== undefined) throw new QueryDeniedError(refused);
}
