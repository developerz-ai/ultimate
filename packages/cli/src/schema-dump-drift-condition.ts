// Single responsibility: a rule's SQL, as the entity expression that renders it: a partial index's
// `where`, an invariant's predicate. Two spellings reach it, one grammar: Postgres' own, off the
// schema dump (`(state = 'open'::text)`), and the generator's, off a snapshot (`state = 'open'`).
// `undefined` for anything an entity has no word for: half a rule is worse than none.

import type { EntityDescriptionLike } from '@ultimat3/db';

interface Bare {
  readonly at: number;
  readonly char: string;
  /** Parentheses open around this character. A closing one reads the depth its opener did. */
  readonly depth: number;
}

/** Every character outside a quoted name or literal. A doubled quote closes and reopens: the same. */
function* bare(text: string): Generator<Bare> {
  let depth = 0;
  let quote = '';
  for (let at = 0; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (quote !== '') {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ')') depth -= 1;
    yield { at, char, depth };
    if (char === '(') depth += 1;
  }
}

/** `(inner) rest`, split at the parenthesis closing the first one. */
export function parenthesised(
  text: string,
): { readonly inner: string; readonly rest: string } | undefined {
  if (!text.startsWith('(')) return undefined;
  for (const { at, char, depth } of bare(text)) {
    if (char === ')' && depth === 0) return { inner: text.slice(1, at), rest: text.slice(at + 1) };
  }
  return undefined;
}

/** `text` cut at each `separator` that no parenthesis or quote holds. */
export function split(text: string, separator: string): readonly string[] {
  const parts: string[] = [];
  let from = 0;
  for (const { at, depth } of bare(text)) {
    if (depth !== 0 || at < from || !text.startsWith(separator, at)) continue;
    parts.push(text.slice(from, at));
    from = at + separator.length;
  }
  return [...parts, text.slice(from)];
}

/** A column as Postgres prints one: quoted only when it must be (`"order"`). */
export const COLUMN = '(?:"[^"]+"|[a-z_][a-z0-9_$]*)';
/** `'…'`, or `E'…'` where a backslash is doubled; Postgres casts the text, the generator does not. */
const LITERAL = "E?'(?:[^']|'')*'";
const STRING = `${LITERAL}(?:::text)?`;
/** Whole or decimal, below 2^53; any other cast is a type an entity has no word for. */
const NUMBER = '-?\\d{1,15}(?:\\.\\d+)?';

const pattern = (source: string): RegExp => new RegExp(`^${source}$`, 'is');
const AT_LEAST = pattern(`(.+) >= (${NUMBER})`);
const MIN_LENGTH = pattern('char_length\\((.+)\\) >= (\\d{1,15})');
const CONTAINS = pattern(`position\\((${STRING}) in (.+)\\) > 0`);
/** The generator's alone: `matches()` held its pattern portable, and one written by hand may not be. */
const MATCHES = pattern(`(.+) (~\\*?) (${LITERAL})`);
const BARE_SLASH = /(?:^|[^\\])(?:\\\\)*\//;
const NULL_TEST = pattern('(.+) is (not )?null');
const EQUALS = pattern('(.+?) = (.+)');
const TRIMMED = pattern('btrim\\((.+)\\)');

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** A string as TypeScript source, in single quotes wherever that needs no escape. */
export const quoted = (value: string): string =>
  /['\\\n\r]/.test(value) ? JSON.stringify(value) : `'${value}'`;

/** The value of a `STRING`. */
function textOf(literal: string): string {
  const escaped = /^e/i.test(literal);
  const body = literal.slice(escaped ? 2 : 1, literal.lastIndexOf("'")).replaceAll("''", "'");
  return escaped ? body.replaceAll('\\\\', '\\') : body;
}

export interface Columns {
  /** The property declaring a physical column; a money column's parts are no property of their own. */
  readonly propertyOf: (column: string) => string | undefined;
  /** What an expression reads it as: `c.state`, and `c.fee.minor` for a part of a money column. */
  readonly readOf: (column: string) => string | undefined;
}

export function columnsOf(entity: EntityDescriptionLike): Columns {
  const money = entity.columns
    .filter((column) => column.kind === 'char' && column.property.endsWith('Currency'))
    .map((column) => column.property.slice(0, -'Currency'.length));
  const access = (property: string): string =>
    IDENTIFIER.test(property) ? `c.${property}` : `c[${quoted(property)}]`;
  const properties = new Map<string, string>();
  const reads = new Map<string, string>();
  for (const { column, property } of entity.columns) {
    const whole = money.find((name) =>
      ['Minor', 'Currency', 'Scale'].some((end) => property === name + end),
    );
    if (whole === undefined) {
      properties.set(column, property);
      reads.set(column, access(property));
    } else if (!property.endsWith('Scale')) {
      reads.set(column, `${access(whole)}.${property.slice(whole.length).toLowerCase()}`);
    }
  }
  const bareName = (column: string): string =>
    column.startsWith('"') ? column.slice(1, -1) : column;
  return {
    propertyOf: (column) => properties.get(bareName(column)),
    readOf: (column) => reads.get(bareName(column)),
  };
}

function termOf(text: string, columns: Columns): string | undefined {
  const inner = TRIMMED.exec(text)?.[1];
  if (inner === undefined) return columns.readOf(text);
  const term = termOf(inner, columns);
  return term === undefined ? undefined : `${term}.trimmed()`;
}

/** One comparison: a term, and the method of the entity language that renders it. */
function comparisonOf(text: string, columns: Columns): string | undefined {
  const on = (term: string | undefined, method: string): string | undefined => {
    const subject = termOf(term ?? '', columns);
    return subject === undefined ? undefined : `${subject}.${method}`;
  };
  const length = MIN_LENGTH.exec(text);
  if (length !== null) return on(length[1], `minLength(${length[2]})`);
  const held = CONTAINS.exec(text);
  if (held !== null) return on(held[2], `contains(${quoted(textOf(held[1] ?? ''))})`);
  const match = MATCHES.exec(text);
  if (match !== null) {
    const source = textOf(match[3] ?? '');
    // `url()`'s own check: a bare slash ends the literal, and escaped it is another constraint.
    if (BARE_SLASH.test(source)) return undefined;
    return on(match[1], `matches(/${source}/${match[2] === '~*' ? 'i' : ''})`);
  }
  const absent = NULL_TEST.exec(text);
  if (absent !== null) return on(absent[1], absent[2] === undefined ? 'isNull()' : 'isNotNull()');
  const bound = AT_LEAST.exec(text);
  if (bound !== null) return on(bound[1], `atLeast(${bound[2]})`);
  const equal = EQUALS.exec(text);
  if (equal === null) return on(text, 'isTrue()');
  const operand = equal[2] ?? '';
  if (pattern(STRING).test(operand)) return on(equal[1], `eq(${quoted(textOf(operand))})`);
  if (pattern(`${NUMBER}|true|false`).test(operand)) return on(equal[1], `eq(${operand})`);
  const other = termOf(operand, columns);
  return other === undefined ? undefined : on(equal[1], `eq(${other})`);
}

export function conditionOf(text: string, columns: Columns): string | undefined {
  const whole = parenthesised(text);
  if (whole?.rest === '') return conditionOf(whole.inner, columns);
  for (const [keyword, combinator] of [
    [' and ', 'allOf'],
    [' or ', 'anyOf'],
  ] as const) {
    const upper = split(text, keyword.toUpperCase());
    const parts = upper.length === 1 ? split(text, keyword) : upper;
    if (parts.length === 1) continue;
    const sides = parts.map((part) => conditionOf(part, columns));
    return sides.includes(undefined) ? undefined : `${combinator}(${sides.join(', ')})`;
  }
  // `(a) = (b)` between two predicates is iff there; `a = b` between two values is a comparison.
  const after = whole?.rest.startsWith(' = (') ? parenthesised(whole.rest.slice(3)) : undefined;
  if (whole === undefined || after?.rest !== '') return comparisonOf(text, columns);
  const sides = [conditionOf(whole.inner, columns), conditionOf(after.inner, columns)];
  return sides.includes(undefined) ? undefined : `iff(${sides.join(', ')})`;
}
