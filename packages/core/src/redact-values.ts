// Single responsibility: redaction by VALUE, from screening app matchers at registration to
// rewriting text and numeric leaves at every sink.
// Mechanism only: the framework registers no pattern. `logger-redact.ts` owns the public door
// (`redactValues`) so the redaction generation stays in one place.

import { type CodedErrorInit, UltimateError } from './errors';

export type RedactionPath = readonly (string | number)[];

/**
 * What a value was before it was matched as text: `'number'` for a number or a bigint, `'text'` for
 * everything else, a date and a count of bytes among them. `1650` and `"1650"` are one text.
 */
export type RedactValueKind = 'text' | 'number';

/** One value matcher: every match of `pattern` (which carries `g`) becomes `replace`. */
export interface RedactValueMatcher {
  readonly pattern: RegExp;
  /** `String.prototype.replace`'s replacement: `$1`, `$&` and friends work. */
  readonly replace: string;
  /**
   * Pure, synchronous selector for the original text and its path from the input record root.
   * Keys are verbatim, array indices are zero-based, and standalone text has an empty path.
   * If the selector throws, the pattern still applies.
   */
  readonly when?: (text: string, path: readonly (string | number)[]) => boolean;
  /**
   * The only kind of value the matcher is for, asked before `when`: `'text'` leaves every number as it
   * is, whatever its digits. Absent, both are matched, and so they are under a word that is no kind.
   */
  readonly kind?: RedactValueKind;
}

export class RedactPatternUnsafeError extends UltimateError {
  static readonly code = 'X_REDACT_PATTERN_UNSAFE';
  override readonly name = 'RedactPatternUnsafeError';
  constructor(init: CodedErrorInit) {
    super({ ...init, code: RedactPatternUnsafeError.code });
  }
}

const matchers: RedactValueMatcher[] = [];
let hasSelectors = false;

export const EMPTY_REDACTION_PATH: RedactionPath = Object.freeze([]);

/** Value-only matchers do not need path allocation in the structured walks. */
export function appendRedactionPath(path: RedactionPath, key: string | number): RedactionPath {
  return hasSelectors ? [...path, key] : path;
}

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
  const nextHasSelectors = hasSelectors || list.some((matcher) => matcher.when !== undefined);
  matchers.push(...list);
  hasSelectors = nextHasSelectors;
}

/** Whether a matcher is for the other kind alone. A word that is neither masks, and never leaks. */
const passesOver = (only: RedactValueMatcher['kind'], kind: RedactValueKind): boolean =>
  kind === 'number' ? only === 'text' : only === 'number';

function selected(when: RedactValueMatcher['when'], text: string, path: RedactionPath): boolean {
  try {
    return when?.(text, path) !== false;
  } catch {
    // Falling back to the screened pattern avoids both leaking a match and aborting the sink.
    return true;
  }
}

/** Replace matches in registration order, but let all selectors see the original text. */
export function redactedValue(
  text: string,
  path: RedactionPath = EMPTY_REDACTION_PATH,
  kind: RedactValueKind = 'text',
): string {
  if (matchers.length === 0) return text;
  let out = text;
  for (const { pattern, replace, when, kind: only } of matchers) {
    if (passesOver(only, kind)) continue;
    if (when === undefined || selected(when, text, path)) out = out.replace(pattern, replace);
  }
  return out;
}

/** Only a rewrite changes a number's output type. */
export function redactedScalar(value: string | number, path: RedactionPath): string | number {
  if (typeof value === 'string') return redactedValue(value, path);
  if (matchers.length === 0) return value;
  const text = String(value);
  const out = redactedValue(text, path, 'number');
  return out === text ? value : out;
}
