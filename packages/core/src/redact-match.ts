// Single responsibility: one `redactValues()` matcher applied to one text — every match rewritten,
// or, where the matcher carries `when`, only the ones it does not say to leave.

/** One value matcher: every match of `pattern` (which carries `g`) becomes `replace`. */
export interface RedactValueMatcher {
  readonly pattern: RegExp;
  /** `String.prototype.replace`'s replacement: `$1`, `$&` and friends work. */
  readonly replace: string;
  /**
   * Asked about each match, with the FIELD it was found under: `false` leaves that match in clear,
   * any other answer — a throw included — redacts it. `path` is the field names from the outermost
   * in (`['order', 'items', 'iban']`; a list adds no name of its own), so `path.at(-1)` is the field
   * itself, and `[]` is a log line's message. What tells an app's own id from a secret spelt alike.
   */
  readonly when?: ((match: string, path: readonly string[]) => boolean) | undefined;
  /**
   * Offer number and bigint fields to this matcher too, as their decimal text: `{ card: 4111… }`.
   * Off unless said, because a digit pattern written for text also matches a count, a page, a
   * duration. A number with no match stays a number.
   */
  readonly numbers?: boolean | undefined;
}

/** The field a value sits under, innermost first. One per nested RECORD, never one per leaf. */
export interface FieldFrame {
  readonly key: string;
  readonly parent: FieldFrame | undefined;
}

/** The names from the outermost in. Built only when a `when` is asked. */
function pathOf(key: string | undefined, parent: FieldFrame | undefined): readonly string[] {
  const path: string[] = key === undefined ? [] : [key];
  for (let frame = parent; frame !== undefined; frame = frame.parent) path.push(frame.key);
  return path.reverse();
}

const SUBSTITUTION = /\$(?:([$&`'])|(\d\d?)|<([^>]*)>)/g;
/** Where the pattern names no group, `$<` is plain text: what follows it is still expanded. */
const UNNAMED = /\$(?:([$&`'])|(\d\d?))/g;

/** What the callback form of `String.prototype.replace` hands over, after the match. */
interface MatchParts {
  readonly captures: readonly (string | undefined)[];
  readonly offset: number;
  readonly text: string;
  readonly named: Readonly<Record<string, string | undefined>> | undefined;
}

/** The arguments of a replace callback: captures, offset, the whole text, then any named groups. */
function partsOf(args: readonly unknown[]): MatchParts {
  const last = args.at(-1);
  const named = typeof last === 'object' && last !== null ? last : undefined;
  const end = named === undefined ? args.length : args.length - 1;
  return {
    captures: args.slice(0, end - 2) as (string | undefined)[],
    offset: args[end - 2] as number,
    text: args[end - 1] as string,
    named: named as MatchParts['named'],
  };
}

/**
 * `replace` for one match, expanded as `String.prototype.replace` expands a STRING replacement: a
 * callback's return is taken literally, and a matcher must not change meaning by gaining a `when`.
 */
function expanded(replace: string, match: string, args: readonly unknown[]): string {
  if (!replace.includes('$')) return replace;
  const { captures, offset, text, named } = partsOf(args);
  const spelled = named === undefined ? UNNAMED : SUBSTITUTION;
  return replace.replace(spelled, (token, sign?: string, digits?: string, ...rest: unknown[]) => {
    if (sign === '$') return '$';
    if (sign === '&') return match;
    if (sign === '`') return text.slice(0, offset);
    if (sign === "'") return text.slice(offset + match.length);
    if (named !== undefined && typeof rest[0] === 'string') return named[rest[0]] ?? '';
    if (digits === undefined) return token;
    // `$12` is group 12 where there are twelve, else group 1 and a `2`; `$0` and `$9` of two stay.
    const both = Number(digits);
    if (both >= 1 && both <= captures.length) return captures[both - 1] ?? '';
    const one = Number(digits[0]);
    if (digits.length === 2 && one >= 1 && one <= captures.length) {
      return `${captures[one - 1] ?? ''}${digits[1]}`;
    }
    return token;
  });
}

/** `text` with this matcher's matches rewritten: `key` under `parent` is where the text sits. */
export function applyMatcher(
  matcher: RedactValueMatcher,
  text: string,
  key: string | undefined,
  parent: FieldFrame | undefined,
): string {
  const { pattern, replace, when } = matcher;
  if (when === undefined) return text.replace(pattern, replace);
  let path: readonly string[] | undefined;
  return text.replace(pattern, (match: string, ...args: unknown[]) => {
    path ??= pathOf(key, parent);
    let left = false;
    try {
      left = when(match, path) === false;
    } catch {
      // The app's predicate failed on a value nobody has vouched for: fail closed, it is redacted.
    }
    return left ? match : expanded(replace, match, args);
  });
}
