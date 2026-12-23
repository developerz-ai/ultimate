// A predicate that returned neither a boolean nor a decision has not said "no" — it has said
// nothing. Its denial is marked here so `not()` can tell the two apart: inverting this one admits
// exactly the actor a ban rule was written to refuse.
import { logger } from '@ultimat3/core';
import type { PolicyDecision } from './policy';

/** The one log message this writes: a subscriber matches `log.record`'s `message` against it. */
export const PREDICATE_NON_ANSWER = 'policy.predicate_non_answer';

/**
 * Beside the decision, never a field on it: `PolicyDecision` is a published shape that reaches the
 * wire, and a caller who builds one by hand has answered.
 */
const nonAnswers = new WeakSet<PolicyDecision>();

/** Rules already warned about. Bounded by the permission set: a rule's label is its permission. */
const warned = new Set<string>();

/** Test seam: the next non-answer of every rule warns again. */
export const resetNonAnswerWarnings = (): void => warned.clear();

/** What came back, by KIND only: a predicate may return the row, and no log line carries a row. */
const kindOf = (value: unknown): string => {
  if (value instanceof Promise) return 'a Promise';
  if (value === null) return 'null';
  return value === undefined ? 'undefined' : `a value of type ${typeof value}`;
};

/**
 * Once per rule per process: a live query evaluates a rule per subscriber per change, so a line per
 * evaluation would be the outage. Every environment — the rule is wrong in production too.
 */
const warn = (rule: string, returned: string): void => {
  if (warned.has(rule)) return;
  warned.add(rule);
  logger.warn(PREDICATE_NON_ANSWER, {
    code: 'X_POLICY_PREDICATE_NON_ANSWER',
    rule,
    returned,
    cause: `the predicate of ${rule} returned ${returned}, which is neither a boolean nor a decision, so every rule built on it denies — not(${rule}) included`,
    fix: `can('${rule}', ({ actor, row }) => row?.ownerId === actor?.id)   # the shape: edit that predicate to return true or false on every path — not async (load the row first, pass it as row), a flag that may be absent compared with === true`,
  });
};

/** The denial of a predicate that gave no answer: `reason` as the caller words it, and marked. */
export const nonAnswerDenial = (rule: string, answer: unknown, reason: string): PolicyDecision => {
  // The rule has already denied and nothing awaits this Promise: left alone, its rejection is an
  // unhandled one, which ends the process for a request that was merely refused.
  if (answer instanceof Promise) answer.catch(() => undefined);
  warn(rule, kindOf(answer));
  const decision: PolicyDecision = { allowed: false, reason, code: 'X_FORBIDDEN' };
  nonAnswers.add(decision);
  return decision;
};

/** Whether a denial stands for "no answer" — which `not()` propagates and `or()` reports first. */
export const isNonAnswer = (decision: PolicyDecision): boolean => nonAnswers.has(decision);
