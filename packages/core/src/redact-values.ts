// Single responsibility: redaction by VALUE — the app's registered `{ pattern, replace }` matchers,
// the screen each passes at registration, and the one rewrite every sink applies to a string leaf.
// Mechanism only: the framework registers no pattern. `logger-redact.ts` owns the public door
// (`redactValues`) so the redaction generation stays in one place.

import { type CodedErrorInit, UltimateError } from './errors';
import { applyMatcher, type FieldFrame, type RedactValueMatcher } from './redact-match';

export type { FieldFrame, RedactValueMatcher } from './redact-match';

export class RedactPatternUnsafeError extends UltimateError {
  static readonly code = 'X_REDACT_PATTERN_UNSAFE';
  override readonly name = 'RedactPatternUnsafeError';
  constructor(init: CodedErrorInit) {
    super({ ...init, code: RedactPatternUnsafeError.code });
  }
}

const matchers: RedactValueMatcher[] = [];
/** The ones that asked for numbers: apart, so a line of counts costs one compare per number. */
const numberMatchers: RedactValueMatcher[] = [];

/**
 * A REPEATING quantifier at `index`: `*`, `+`, or a brace count whose upper bound exceeds one —
 * `{2}`, `{2,}`, `{2,40}`. A bounded count is no defence: `(a+){2,40}b` took 2 s on 44 characters.
 * Only `?`, `{0,1}` and `{1}` are non-repeating.
 */
function repeatingAt(source: string, index: number): boolean {
  const char = source[index];
  if (char === '*' || char === '+') return true;
  if (char !== '{') return false;
  const count = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(index));
  if (count === null) return false;
  const [, low, comma, high] = count;
  const upper = comma === undefined ? Number(low) : high === '' ? Infinity : Number(high);
  return upper > 1;
}

/**
 * Whether a repeated group itself contains a repeating quantifier — `(a+)+`, `(\w+\s?)*`,
 * `((ab)*c)+`, `(a+){2,40}`: the shape that backtracks exponentially on a near-miss. A scan, not a
 * proof: overlapping alternation (`(a|a)*`) passes. It refuses the obvious, at registration, where
 * the alternative was a log line that never finishes rendering.
 */
export function hasNestedQuantifier(source: string): boolean {
  const groups: boolean[] = [];
  let inClass = false;
  let closedQuantified = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\') {
      index += 1;
      closedQuantified = false;
    } else if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') {
      inClass = true;
      closedQuantified = false;
    } else if (char === '(') {
      groups.push(false);
      closedQuantified = false;
    } else if (char === ')') {
      closedQuantified = groups.pop() ?? false;
      if (closedQuantified && groups.length > 0) groups[groups.length - 1] = true;
    } else if (repeatingAt(source, index)) {
      if (closedQuantified) return true;
      if (groups.length > 0) groups[groups.length - 1] = true;
    } else {
      closedQuantified = false;
    }
  }
  return false;
}

/** Why `matcher` cannot be registered, or `undefined` when it can. */
function refusal(matcher: RedactValueMatcher): string | undefined {
  const { pattern } = matcher;
  if (!pattern.flags.includes('g')) return 'has no g flag, so only its first match is replaced';
  if (pattern.flags.includes('y')) return 'is sticky (y), so it matches only at a value’s start';
  if (hasNestedQuantifier(pattern.source)) {
    return 'repeats a group that holds a repeating quantifier, which backtracks exponentially';
  }
  if (new RegExp(pattern.source, pattern.flags.replace('g', '')).test('')) {
    return 'matches the empty string, so its replacement lands between every character';
  }
  return undefined;
}

function fixFor(pattern: RegExp): string {
  const flags = pattern.flags.replace('y', '');
  const withG = flags.includes('g') ? flags : `${flags}g`;
  return `in the redactValues([...]) call, use /${pattern.source}/${withG} with no group that is quantified and holds a quantifier (write (?:a+)+ as a+), and require at least one character`;
}

/** Screen every matcher, then add them all — one refusal registers none of the list. */
export function addValueMatchers(list: readonly RedactValueMatcher[]): void {
  for (const matcher of list) {
    const why = refusal(matcher);
    if (why === undefined) continue;
    throw new RedactPatternUnsafeError({
      cause: `the redaction pattern /${matcher.pattern.source}/${matcher.pattern.flags} ${why}`,
      fix: fixFor(matcher.pattern),
      meta: { pattern: matcher.pattern.source, flags: matcher.pattern.flags },
    });
  }
  matchers.push(...list);
  numberMatchers.push(...list.filter((matcher) => matcher.numbers === true));
}

/**
 * `text` with every registered match replaced. No matcher registered: `text`, at one compare. `key`
 * is the field the text was found under and `parent` the records around it; neither is a message.
 */
export function redactedValue(text: string, key?: string, parent?: FieldFrame): string {
  if (matchers.length === 0) return text;
  let out = text;
  for (const matcher of matchers) out = applyMatcher(matcher, out, key, parent);
  return out;
}

/**
 * A number's text after the matchers that asked for numbers, or `undefined` when none of them
 * matched it: the caller then keeps the NUMBER, so a count stays one in the log line's JSON.
 */
export function redactedNumber(
  value: number | bigint,
  key?: string,
  parent?: FieldFrame,
): string | undefined {
  if (numberMatchers.length === 0) return undefined;
  const text = String(value);
  let out = text;
  for (const matcher of numberMatchers) out = applyMatcher(matcher, out, key, parent);
  return out === text ? undefined : out;
}

/** Every string leaf of an already JSON-safe record (an error's `toJSON()`), rewritten. */
export function redactedStrings(
  record: Readonly<Record<string, unknown>>,
  parent: FieldFrame | undefined,
  depth = 0,
): Readonly<Record<string, unknown>> {
  if (matchers.length === 0) return record;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record))
    out[key] = leaves(entry, key, parent, depth + 1);
  return out;
}

function leaves(
  value: unknown,
  key: string,
  parent: FieldFrame | undefined,
  depth: number,
): unknown {
  if (typeof value === 'string') return redactedValue(value, key, parent);
  if (value === null || typeof value !== 'object') return value;
  // Cut, never passed through: a string below the limit would leave unredacted. Same marker and
  // the same limit as `serialise` (`logger-redact.ts`).
  if (depth >= 6) return '[depth-limit]';
  if (Array.isArray(value)) return value.map((item) => leaves(item, key, parent, depth + 1));
  return redactedStrings(value as Record<string, unknown>, { key, parent }, depth);
}
