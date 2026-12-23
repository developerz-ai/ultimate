// The refusals the two DECLARED capabilities raise at call time — full-text search and a state
// machine. Split from `errors.ts` at the 500-line ceiling; the codes and their titles stay there,
// because a registry with two homes is a registry that disagrees with itself.

import { renderFixShellArg } from '@ultimat3/core';
import { EntityError } from './errors';

/**
 * A `matches` predicate on an entity whose columns declare no `.searchable()`.
 *
 * Raised where the STATEMENT would be built, not where the chain was written, because both drivers
 * reach it: an entity's search vector is derived from its columns, so there is nothing else the
 * predicate could name and no vector to guess at.
 */
export const searchUndeclared = (entityName: string): EntityError =>
  new EntityError({
    code: 'X_SEARCH_UNDECLARED',
    cause: `${entityName} has no searchable column, so there is no tsvector to match against`,
    // Screened where it enters the command: the line is pasted, and `$(…)` runs inside "…".
    fix: `text().searchable()   // on a text() column of ${entityName}, then: x db gen "search ${renderFixShellArg(entityName, '<entity>')}"`,
  });

/**
 * A full-text match asked of `memoryDriver()`. REFUSED rather than emulated, and that is the whole
 * decision: `to_tsvector` stems, drops stop words and applies a language's own rules, and
 * `websearch_to_tsquery` parses quoted phrases and `-`negation — a JS token comparison is a
 * DIFFERENT question with the same shape, so it would answer green in a unit test and differently
 * in production, which is the one outcome the two-driver split exists to prevent.
 */
export const searchInMemory = (entityName: string): EntityError =>
  new EntityError({
    code: 'X_SEARCH_IN_MEMORY',
    cause: `memoryDriver() cannot stem, weight or rank a tsvector, so a search of ${entityName} has no answer it could give that Postgres would agree with`,
    fix: `bun test ./<name>.live.test.ts   # with TEST_DATABASE_URL set, after moving this read into it — packages/entity/src/pg-search.live.test.ts is the model`,
  });

/**
 * `transition()` on a column that declares no `.transitions()`.
 *
 * A declaration bug and not a caller's, which is why it lists the columns that DO declare one: the
 * repair is naming a different column or writing the table, and both are edits to source.
 */
export const stateUndeclared = (
  entityName: string,
  column: string,
  machines: readonly string[],
): EntityError =>
  new EntityError({
    code: 'X_STATE_UNDECLARED',
    cause: `${entityName}.${column} declares no state machine, so there is no transition to check`,
    fix:
      machines.length === 0
        ? `enumerated(['draft', 'published']).transitions({ draft: ['published'], published: [] })   // on ${entityName}.${column}: every value the set declares needs an entry`
        : `${entityName} declares a machine on: ${machines.join(', ')}`,
  });

/**
 * Why a move is not in the machine. THREE conditions and one code, because they share one repair —
 * the move is not in the table — and each states its own fact, because they are not the same
 * mistake and the fix line differs.
 *
 * `unknown-state` is separate from `terminal` for a reason a test found: an unknown state has no
 * outgoing moves either, so a single "no legal moves" branch reported a typo as "the row is
 * terminal in <typo>" — a sentence about a state that does not exist. Reachable from JS, and from
 * a `from` that came out of parsed JSON.
 *
 * `terminal` is separate from the ordinary case because "no legal moves" reads like a missing
 * declaration and is not one: an empty list is how a terminal state is written.
 */
export type IllegalTransition =
  | { readonly reason: 'unknown-state'; readonly states: readonly string[] }
  | { readonly reason: 'terminal' }
  | { readonly reason: 'not-declared'; readonly legal: readonly string[] };

export const stateTransitionIllegal = (
  entityName: string,
  column: string,
  from: string,
  to: string,
  detail: IllegalTransition,
): EntityError => {
  const subject = `${entityName}.${column}`;
  if (detail.reason === 'unknown-state') {
    return new EntityError({
      code: 'X_STATE_TRANSITION_ILLEGAL',
      cause: `"${from}" is not a state of ${subject} — it declares: ${detail.states.join(' | ')}`,
      fix: `db.${entityName}.transition('${column}', id, { from: '${detail.states[0] ?? from}', to: '${to}' })   # name a state the enumerated() set declares`,
    });
  }
  if (detail.reason === 'terminal') {
    return new EntityError({
      code: 'X_STATE_TRANSITION_ILLEGAL',
      cause: `${subject} is terminal in "${from}": the machine declares no move out of it, so "${to}" is not one`,
      fix: `transitions({ '${from}': ['${to}'], … })   // add the move to the table — or move the row before it reaches "${from}"`,
    });
  }
  return new EntityError({
    code: 'X_STATE_TRANSITION_ILLEGAL',
    cause: `${subject} has no move from "${from}" to "${to}" — from "${from}" it may go to: ${detail.legal.join(', ')}`,
    fix: `db.${entityName}.transition('${column}', id, { from: '${from}', to: '${detail.legal[0]}' })   # or add "${to}" to the "${from}" entry of the transitions() table`,
  });
};

/**
 * The conditional update matched no row, and the row is in a different state than the caller named.
 *
 * This is the lost update, caught: two callers both read "pending", both found the move legal, and
 * the second one's statement carried `status = 'pending'` in its predicate and matched nothing. The
 * state in the cause is READ BACK after the refusal, so it is a diagnosis and never the decision —
 * the decision was the statement, and it was atomic.
 */
export const stateConflict = (
  entityName: string,
  column: string,
  id: string,
  key: string,
  expected: string,
  actual: string,
): EntityError =>
  new EntityError({
    code: 'X_STATE_CONFLICT',
    cause: `${entityName}.${column} named "${expected}" for row ${id}, which is in "${actual}" — something moved it first`,
    fix: `db.${entityName}.where({ ${key}: id }).one()   # re-read the row and decide again against "${actual}" — a transition names the state it expects, so a stale read is refused rather than overwritten`,
  });

/**
 * The conditional update matched no row, the row IS in the named state, and a column the decision
 * read no longer holds the value it read (#702). The same code as the stale state because it is the
 * same refusal — the caller decided about a row that has since changed — and the same remedy: read
 * again and decide again. Names the columns, never their values: those are row data.
 */
export const stateRowChanged = (
  entityName: string,
  column: string,
  id: string,
  key: string,
  changed: readonly string[],
): EntityError =>
  new EntityError({
    code: 'X_STATE_CONFLICT',
    cause: `${entityName}.${column} move for row ${id} was decided on ${changed.join(', ')}, which changed before the move landed — something rewrote the row the decision read`,
    fix: `db.${entityName}.where({ ${key}: id }).one()   # re-read the row and decide again: a transition carries what its decision read, so a stale decision is refused rather than applied`,
  });
