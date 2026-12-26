// Single responsibility: which names in an expression are a column's, and which only look like it: a
// function, a type, a qualifier, an argument, a part of a date, a word Postgres keeps for itself. For
// a rename, which respells them, and for a drop, which takes with it what reads the column.

import { foldIdentifier, IDENTIFIER_CHAR, noiseAt, RESERVED_WORDS } from './sql-scan';
import { pastComments } from './sql-tokens';

/** After these a name is a type's or a collation's, whether or not its schema stands between. */
const NAMES_A_TYPE = /(?:::|\bas|\bcollate)$/i;
/** After this it is a field of what the parentheses hold: `(address).city`. */
const NAMES_A_FIELD = /\)\s*\.$/;
/** After these it is a part of a date: `extract(year from at)`. */
const NAMES_A_PART = /(?:\bextract\s*\(|\binterval\s*'[^']*'(?:\s*\w+\s+to)?)$/i;
/**
 * Before these it is a function's, a qualifier or an argument's. Before a literal it is that one's
 * type (`date '2026-01-01'`) or how it is read (`E'a'`): no operand follows another.
 */
const IS_ANOTHER = /^(?:[(.'$]|=>|:=)/;
/** What Postgres spells in several words: a type, and the operator that has one's words in it. */
const SEVERAL_WORDS =
  /(?:double\s+precision|(?:national\s+)?char(?:acter)?\s+varying|national\s+char(?:acter)?|bit\s+varying|time(?:stamp)?\s*(?:\(\s*\d+\s*\)\s*)?with(?:out)?\s+time\s+zone|at\s+time\s+zone)(?![\w$\u0080-\uffff])/iy;

/**
 * `code` without the qualifier it ends in: `at::pg_catalog.` is `at::`. A walk and no pattern, which
 * would look for the end of the name again from every `::` in the text.
 */
function unqualified(code: string): string {
  let rest = code.trimEnd();
  while (rest.endsWith('.')) {
    rest = rest.slice(0, -1).trimEnd();
    let start = rest.length;
    if (rest.endsWith('"')) {
      start = rest.lastIndexOf('"', start - 2);
      // Two quotes are one quote of the name.
      while (start > 0 && rest[start - 1] === '"') start = rest.lastIndexOf('"', start - 2);
      start = Math.max(start, 0);
    } else {
      while (start > 0 && IDENTIFIER_CHAR.test(rest[start - 1] ?? '')) start -= 1;
    }
    rest = rest.slice(0, start).trimEnd();
  }
  return rest;
}

/** Whether what stands before a name says it is no column's. */
const namesAnother = (code: string): boolean =>
  NAMES_A_PART.test(code.trimEnd()) ||
  NAMES_A_FIELD.test(code.trimEnd()) ||
  NAMES_A_TYPE.test(unqualified(code));

/**
 * `expression` with the column under its new name, quoted or bare as it was. A literal is data, and
 * what stands around a name says when it is another thing's. A bare word Postgres keeps for itself is
 * never a column's: the `null` of `flag is null` stays, and a new name that is one is quoted.
 */
export function respelled(expression: string, from: string, to: string): string {
  let out = '';
  /** `out` without its comments, for what stands before a name. */
  let code = '';
  const isColumn = (end: number): boolean =>
    !namesAnother(code) && !IS_ANOTHER.test(pastComments(expression.slice(end)));
  const bare = RESERVED_WORDS.has(to) ? `"${to}"` : to;
  let at = 0;
  while (at < expression.length) {
    const noise = noiseAt(expression, at);
    if (noise !== null) {
      const span = expression.slice(at, noise.end);
      const named = noise.kind === 'identifier' && span === `"${from}"` && isColumn(noise.end);
      out += named ? `"${to}"` : span;
      code += noise.kind.endsWith('comment') ? ' ' : span;
      at = noise.end;
      continue;
    }
    SEVERAL_WORDS.lastIndex = at;
    const [several = ''] = SEVERAL_WORDS.exec(expression) ?? [];
    let end = at + several.length;
    while (end < expression.length && IDENTIFIER_CHAR.test(expression[end] ?? '')) end += 1;
    if (end === at) {
      out += expression[at];
      code += expression[at];
      at += 1;
      continue;
    }
    const word = expression.slice(at, end);
    const name = foldIdentifier(word);
    out += name === from && !RESERVED_WORDS.has(name) && isColumn(end) ? bare : word;
    code += word;
    at = end;
  }
  return out;
}

/** Whether `expression` reads the column: what goes with it when Postgres drops that. */
export const namesColumn = (expression: string, column: string): boolean =>
  respelled(expression, column, `${column}?`) !== expression;
