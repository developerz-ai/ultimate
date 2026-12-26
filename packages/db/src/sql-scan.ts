// Single responsibility: name the span of SQL text starting at one offset — a comment, a literal,
// a quoted identifier, a dollar-quoted body, or none of them. One scanner, because a splitter that
// disagreed with a guard about where a literal ends is a `;` sent as data or a `delete` read as
// prose, and the two answers must be the same answer.

/**
 * Postgres's `ident_start`/`dolq_start`: any non-ASCII character too (`\200-\377` per UTF-8 byte),
 * so `$é$` opens a body and `é$x$` is one name — read against a server, `sql-scan.test.ts`.
 */
const IDENTIFIER_START = /[A-Za-z_\u0080-\uffff]/;
/** A tag's `dolq_cont`: an identifier character without the `$`, non-ASCII included. */
const TAG_PART = /[A-Za-z0-9_\u0080-\uffff]/;
/**
 * `ident_cont`: the one class every word scan in this package reads a name with. `$` is legal
 * after the first character (`a$b` is one name, not three) and so is any non-ASCII one — an
 * ASCII-only scan found `col` inside `écol` and never found `prénom` at all.
 */
export const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;

/**
 * An unquoted name as a UTF8 server stores it: ASCII folded to lower case and nothing else —
 * `Évent` stays `Évent` (read against a server, `dependent-view.test.ts`). `toLowerCase()` folded
 * the `É` too and named a column the catalog does not hold.
 */
export const foldIdentifier = (name: string): string =>
  name.replace(/[A-Z]+/g, (run) => run.toLowerCase());

/**
 * The words that are no name unless quoted: Postgres' `reserved` and its `reserved (can be function
 * or type name)`. `flag is null` holds one column, and `flag is "null"` is no expression at all.
 * `column-respelled.test.ts` reads the list off the server.
 */
export const RESERVED_WORDS: ReadonlySet<string> = new Set(
  (
    'all analyse analyze and any array as asc asymmetric authorization binary both case cast check ' +
    'collate collation column concurrently constraint create cross current_catalog current_date ' +
    'current_role current_schema current_time current_timestamp current_user default deferrable desc ' +
    'distinct do else end except false fetch for foreign freeze from full grant group having ilike in ' +
    'initially inner intersect into is isnull join lateral leading left like limit localtime ' +
    'localtimestamp natural not notnull null offset on only or order outer overlaps placing primary ' +
    'references returning right select session_user similar some symmetric system_user table ' +
    'tablesample then to trailing true union unique user using variadic verbose when where window with'
  ).split(' '),
);

export type NoiseKind = 'line-comment' | 'block-comment' | 'string' | 'identifier' | 'dollar-body';

/** A span that is not code: what it is, and the offset just past it. */
export interface NoiseSpan {
  readonly kind: NoiseKind;
  readonly end: number;
}

/** Past a `--` comment, including the newline that ends it. */
function skipLineComment(script: string, index: number): number {
  const newline = script.indexOf('\n', index);
  return newline === -1 ? script.length : newline + 1;
}

/**
 * Past a block comment opening at `index`, or `null` when it never closes. Postgres **nests**
 * them, so the depth is counted rather than matched to the first terminator — a commented-out
 * block that itself contains a comment closes once, and every `;` after that point would otherwise
 * be read as data. Exported for `@ultimat3/mcp`'s read-only check, which REFUSES an unclosed
 * comment where this lexer runs it to the end: one rule for where a comment ends, two readers.
 */
export function endOfBlockComment(script: string, index: number): number | null {
  let depth = 0;
  let at = index;
  while (at < script.length) {
    const char = script[at];
    const next = script[at + 1];
    if (char === '/' && next === '*') {
      depth += 1;
      at += 2;
      continue;
    }
    if (char === '*' && next === '/') {
      depth -= 1;
      at += 2;
      if (depth === 0) return at;
      continue;
    }
    at += 1;
  }
  return null;
}

/** An unclosed comment runs to the end: Postgres reports that syntax error, not this lexer. */
const skipBlockComment = (script: string, index: number): number =>
  endOfBlockComment(script, index) ?? script.length;

/**
 * Past a run closing on `quote`, where a doubled quote is an escaped one — `'it''s'` and
 * `"a""b"` are each one token. `escapes` is the `E''` dialect, the only one where a backslash
 * escapes the character after it; a standard-conforming string carries it as data.
 */
function skipQuoted(script: string, index: number, quote: string, escapes: boolean): number {
  let at = index + 1;
  while (at < script.length) {
    const char = script[at];
    if (escapes && char === '\\') {
      at += 2;
      continue;
    }
    if (char === quote) {
      if (script[at + 1] === quote) {
        at += 2;
        continue;
      }
      return at + 1;
    }
    at += 1;
  }
  return script.length;
}

/** Longer than any name Postgres keeps (63 bytes), so an ordinary script is never held here. */
const LONG_RUN = 64;
/** The last long run of identifier characters walked: `from` is where it starts. */
let longRun = { script: '', from: 0, to: -1 };

/**
 * Whether the `$` at `index` continues an identifier instead of opening a delimiter.
 *
 * The run before it is walked to its start rather than one character being read, because the
 * answer is what that run *began* as: `foo$tag$` is the single identifier Postgres reads it as
 * (`$` is legal after the first character), while `$1$tag$` is a bound parameter followed by a
 * real delimiter — a run opening with a digit or a `$` cannot be an identifier at all.
 */
function insideIdentifier(script: string, index: number): boolean {
  let at = index - 1;
  while (at >= 0 && IDENTIFIER_CHAR.test(script[at] ?? '')) {
    // A scan asks at every `$` of one long name, and each answer begins where the last one did.
    if (at <= longRun.to && at >= longRun.from && script === longRun.script) {
      at = longRun.from - 1;
      break;
    }
    at -= 1;
  }
  if (index - at > LONG_RUN) longRun = { script, from: at + 1, to: index - 1 };
  const first = script[at + 1];
  return at + 1 < index && first !== undefined && IDENTIFIER_START.test(first);
}

/**
 * The `$tag$` opening a dollar-quoted body at `index`, or `null`. A tag is an identifier or
 * empty, which is what keeps a bound parameter out: `$1` cannot open a body, so `where "id" = $1`
 * never swallows the rest of the script.
 *
 * A delimiter also needs separating from the identifier before it, or `select foo$tag$; select
 * 2;` is one statement to us and two to the server — which answers `cannot insert multiple
 * commands into a prepared statement`.
 */
export function dollarTagAt(script: string, index: number): string | null {
  if (script[index] !== '$') return null;
  if (insideIdentifier(script, index)) return null;
  let at = index + 1;
  while (at < script.length) {
    const char = script[at] ?? '';
    const valid = at === index + 1 ? IDENTIFIER_START.test(char) : TAG_PART.test(char);
    if (!valid) break;
    at += 1;
  }
  return script[at] === '$' ? script.slice(index, at + 1) : null;
}

/** Past the body `tag` opened, up to and including the matching close. */
function skipDollarBody(script: string, index: number, tag: string): number {
  const close = script.indexOf(tag, index + tag.length);
  return close === -1 ? script.length : close + tag.length;
}

/**
 * Whether the `'` at `index` opens an `E''` string. The prefix is a whole token, so a trailing
 * `e` on an identifier does not turn the literal beside it into an escape string.
 */
function escapesAt(script: string, index: number): boolean {
  const prefix = script[index - 1];
  if (prefix !== 'E' && prefix !== 'e') return false;
  const before = script[index - 2];
  // `IDENTIFIER_CHAR`, never an ASCII-only class: `éE` and `a$E` are names to Postgres,
  // and reading their `E` as a prefix let a `\'` swallow the `;` before a `drop table`.
  return before === undefined || !IDENTIFIER_CHAR.test(before);
}

/**
 * The non-code span starting at `index`, or `null` when `index` is code.
 *
 * Source order is the whole point: a caller that asked "is there a comment anywhere" before
 * "where do the literals end" reads the `--` in `select '--'; delete from posts` as a comment and
 * erases a live statement. Walking forward one span at a time cannot make that mistake, because
 * by the time the `--` is reached it is already inside the literal that was scanned first.
 *
 * A span left unterminated ends at the end of the text rather than being refused: Postgres names
 * that syntax error precisely, and a second SQL parser competing with it would only report the
 * same fault in worse words.
 */
export function noiseAt(script: string, index: number): NoiseSpan | null {
  const char = script[index];
  if (char === '-' && script[index + 1] === '-') {
    return { kind: 'line-comment', end: skipLineComment(script, index) };
  }
  if (char === '/' && script[index + 1] === '*') {
    return { kind: 'block-comment', end: skipBlockComment(script, index) };
  }
  if (char === "'") {
    return { kind: 'string', end: skipQuoted(script, index, char, escapesAt(script, index)) };
  }
  if (char === '"') {
    return { kind: 'identifier', end: skipQuoted(script, index, char, false) };
  }
  const tag = dollarTagAt(script, index);
  return tag === null ? null : { kind: 'dollar-body', end: skipDollarBody(script, index, tag) };
}
