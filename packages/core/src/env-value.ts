// Single responsibility: one environment variable's text against its declaration — what it parses
// to, what a refusal says was expected, and which accepted values no app can use.

import { numeric } from '@ultimat3/schema';
import type { EnvVarDecl } from './env';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

/** ` >= 1 and <= 10`, for the bounds a numeric declaration names. */
function boundsOf(decl: { readonly min?: number | undefined; readonly max?: number | undefined }) {
  const bounds = [
    ...(decl.min === undefined ? [] : [`>= ${decl.min}`]),
    ...(decl.max === undefined ? [] : [`<= ${decl.max}`]),
  ];
  return bounds.length === 0 ? '' : ` ${bounds.join(' and ')}`;
}

/**
 * ` matching /^sk_/`: the rule a refused value broke, where the type alone reads as satisfied. The
 * pattern of a secret may be built from it, and is not printed.
 */
const matching = (pattern: RegExp | undefined, secret: boolean | undefined): string =>
  pattern === undefined ? '' : ` matching ${secret ? 'its own pattern' : String(pattern)}`;

/** What the declaration takes, WHOLE: `CODE is not a non-empty string` was said of `abc`. */
export function expectation(decl: EnvVarDecl): string {
  switch (decl.type) {
    case 'enum':
      return `one of ${decl.values.join(' | ')}`;
    case 'port':
      return `an integer port 1-65535${boundsOf(decl)}`;
    case 'integer':
      return `an integer${boundsOf(decl)}`;
    case 'number':
      return `a number${boundsOf(decl)}`;
    case 'boolean':
      return `one of ${[...TRUE_VALUES, ...FALSE_VALUES].join(' | ')}`;
    case 'url':
      return `an absolute URL${matching(decl.pattern, decl.secret)}`;
    default:
      return `a non-empty string${matching(decl.pattern, decl.secret)}`;
  }
}

/** A `g`/`y` pattern resumes at its `lastIndex`: a second check would refuse a valid value. */
function matches(declared: RegExp | undefined, raw: string): boolean {
  if (declared === undefined) return true;
  // The declaration's own, whose `test` an app may have written; a frozen one cannot be reset.
  const pattern = Object.isFrozen(declared) ? new RegExp(declared) : declared;
  pattern.lastIndex = 0;
  return pattern.test(raw);
}

export function parseValue(
  decl: EnvVarDecl,
  raw: string,
): { ok: true; value: unknown } | { ok: false } {
  switch (decl.type) {
    case 'boolean': {
      const lowered = raw.toLowerCase();
      if (TRUE_VALUES.has(lowered)) return { ok: true, value: true };
      if (FALSE_VALUES.has(lowered)) return { ok: true, value: false };
      return { ok: false };
    }
    case 'number':
    case 'integer':
    case 'port': {
      // Schema's one decimal reader: `Number()` reads `' '` as 0 and `0x1F90` as 8080.
      const value = numeric(raw);
      if (value === undefined) return { ok: false };
      if (decl.type !== 'number' && !Number.isInteger(value)) return { ok: false };
      if (decl.type === 'port' && (value < 1 || value > 65535)) return { ok: false };
      if (decl.min !== undefined && value < decl.min) return { ok: false };
      if (decl.max !== undefined && value > decl.max) return { ok: false };
      return { ok: true, value };
    }
    case 'enum':
      return (decl.values as readonly string[]).includes(raw)
        ? { ok: true, value: raw }
        : { ok: false };
    case 'url':
      // Its `pattern` is `unusable`'s on this major: it was declared and read by nothing.
      return URL.canParse(raw) ? { ok: true, value: raw } : { ok: false };
    default:
      return matches(decl.pattern, raw) ? { ok: true, value: raw } : { ok: false };
  }
}

/** What a generated fix prints where the operator's value goes. */
export const VALUE_PLACEHOLDER = '<value>';

export interface UnusableValue {
  /** What to set instead. */
  readonly expected: string;
  /** Said of an optional key too: the app may run without it, never with a value it ruled out. */
  readonly optionalToo: boolean;
}

/** Why a value the declaration parsed is still one no app can use; `undefined` when it is fine. */
export function unusable(decl: EnvVarDecl, raw: string): UnusableValue | undefined {
  if (decl.type === 'url' && !matches(decl.pattern, raw)) {
    return { expected: expectation(decl), optionalToo: true };
  }
  if (decl.type !== 'string') return undefined;
  if (raw.trim() === '') return { expected: 'a string that is not blank', optionalToo: false };
  // The fix below pasted as it stands: the next boot found a string and said nothing.
  if (raw === VALUE_PLACEHOLDER) {
    return { expected: `your own value where a fix line prints ${raw}`, optionalToo: false };
  }
  return undefined;
}
