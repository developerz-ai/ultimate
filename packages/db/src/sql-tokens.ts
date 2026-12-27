// Single responsibility: one SQL statement as the words it is made of, for whoever reads a name, a
// type or an argument list off it. Built on `sql-scan.ts`, which says where a comment, a literal, a
// quoted name and a dollar-quoted body end; what a rail makes of the words is its own.

import { dollarTagAt, foldIdentifier, type NoiseKind, noiseAt, RESERVED_WORDS } from './sql-scan';

/**
 * The name `U&"p\006Fsts"` spells, quoted as `"posts"` is, with the `UESCAPE '!'` that may stand
 * after it: `span` is the quoted part, which ends at `end` of `statement`.
 */
export function unescapedName(
  statement: string,
  span: string,
  end: number,
): { readonly name: string; readonly end: number } {
  const code = pastComments(statement.slice(end));
  const literal = /^uescape(?![\w$\u0080-\uffff])/i.test(code) ? pastComments(code.slice(7)) : '';
  const own = /^'([^'])'/.exec(literal)?.[1];
  const mark = (own ?? '\\').replace(/[^\w\s]/, '\\$&');
  const escapes = new RegExp(`${mark}(?:(${mark})|([\\da-fA-F]{4})|\\+([\\da-fA-F]{6}))`, 'g');
  const name = span.replace(escapes, (as, twice?: string, short?: string, long?: string) => {
    if (twice !== undefined) return twice;
    const point = Number.parseInt(short ?? long ?? '', 16);
    // Past the last character there is, the server refuses it: left as it stands.
    if (point > 0x10ffff) return as;
    return point === 0x22 ? '""' : String.fromCodePoint(point);
  });
  return { name, end: own === undefined ? end : statement.trimEnd().length - literal.length + 3 };
}

/** Whether `before` ends in the `U&` that makes the quoted name after it one in escapes. */
export const opensEscapes = (before: string): boolean =>
  /(?:^|[^\w$\u0080-\uffff])u&$/i.test(before.slice(-3));

/**
 * Words, quoted identifiers and punctuation, with comments, literals and dollar bodies gone, and a
 * name in Unicode escapes as the name it is. Why
 * not `stripSqlNoise`, which `destructive.ts` reads: it blanks a quoted identifier too, and these
 * readers have to say WHICH name. A literal is two `'` among them, and what it said goes to `literals`.
 */
export function tokensOf(statement: string, literals: string[] = []): readonly string[] {
  let text = '';
  let index = 0;
  while (index < statement.length) {
    const noise = noiseAt(statement, index);
    if (noise === null) {
      text += statement[index];
      index += 1;
      continue;
    }
    const span = statement.slice(index, noise.end);
    index = noise.end;
    if (noise.kind.endsWith('comment')) text += ' ';
    else if (noise.kind !== 'identifier') {
      text += " '' ";
      literals.push(span);
    } else if (!opensEscapes(text)) text += span;
    else {
      const read = unescapedName(statement, span, noise.end);
      text = `${text.slice(0, -2)}${read.name}`;
      index = read.end;
    }
  }
  return (
    text.match(
      /"(?:[^"]|"")*"|[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\S/g,
    ) ?? []
  );
}

export const isWord = (lexeme: string | undefined, word: string): boolean =>
  lexeme !== undefined && !lexeme.startsWith('"') && lexeme.toLowerCase() === word;

/** What Postgres folds a token to: a quoted one keeps its case, a bare one lowers. */
export const nameOf = (token: string): string =>
  token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : foldIdentifier(token);

/** What Postgres reads as it is written, without quotes. */
const PLAIN_NAME = /^[a-z_\u0080-\uffff][\da-z_$\u0080-\uffff]*$/;
export const quotedName = (name: string): string => `"${name.replaceAll('"', '""')}"`;
/** `name` as SQL has it: bare `Kind` would be `kind`, `a b` two words, and `null` no name. */
export const spelledName = (name: string): string =>
  PLAIN_NAME.test(name) && !RESERVED_WORDS.has(name) ? name : quotedName(name);

/**
 * `text` as each spelling of it is: its tokens, with no comment and one space between them, a name
 * without the quotes it does not need. A literal is data, and stays as `said` has it: as it is.
 */
export function spelledAlike(text: string, said = (literal: string): string => literal): string {
  const literals: string[] = [];
  let isOpen = false;
  const tokens = tokensOf(text, literals).flatMap((token) => {
    if (token.startsWith('"')) return [spelledName(nameOf(token))];
    if (token !== "'") return [foldIdentifier(token)];
    isOpen = !isOpen;
    return isOpen ? [said(literals.shift() ?? '')] : [];
  });
  return tokens.join(' ');
}

/** `statement` at its own length: a comment is spaces, a quoted name one word, a literal its quotes. */
function codeOf(statement: string): string {
  let code = '';
  while (code.length < statement.length) {
    const noise = noiseAt(statement, code.length);
    const length = (noise?.end ?? code.length + 1) - code.length;
    code += noise === null ? statement[code.length] : blankOf(noise.kind).repeat(length);
  }
  return code;
}
const blankOf = (kind: NoiseKind): string =>
  kind === 'identifier' ? '_' : kind.endsWith('comment') ? ' ' : "'";

/** `statement` with the relation after `word` under the name `to`, in the schema it is in. */
export function withRelation(statement: string, word: 'view' | 'index' | 'on', to: string): string {
  const name = String.raw`(?:u&_+(?:\s+uescape\s+'+)?|[\w$\u0080-\uffff]+)`;
  const before = String.raw`\b${word}\s+(?:concurrently\s+)?(?:(?:only|if\s+not\s+exists)\s+)?`;
  const relation = new RegExp(String.raw`${before}(?:${name}\s*\.\s*)*(${name})`, 'di');
  const [start, end] = relation.exec(codeOf(statement))?.indices?.[1] ?? [];
  if (start === undefined || end === undefined) return statement;
  return `${statement.slice(0, start)}${quotedName(to)}${statement.slice(end)}`;
}

/** `[schema.]name` from `at`: the last part folded, the one before it, and where the rest starts. */
export function qualifiedNameAt(
  tokens: readonly string[],
  start: number,
): { name: string; schema: string | undefined; next: number } | undefined {
  let at = start;
  let name = tokens[at];
  let schema: string | undefined;
  at += 1;
  while (tokens[at] === '.') {
    schema = name;
    name = tokens[at + 1];
    at += 2;
  }
  if (name === undefined) return undefined;
  return { name: nameOf(name), schema: schema === undefined ? schema : nameOf(schema), next: at };
}

/** Top-level commas only: `add constraint … (a, b)` is one item. */
export function itemsOf(tokens: readonly string[]): readonly (readonly string[])[] {
  const items: string[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (token === '(') depth += 1;
    if (token === ')') depth -= 1;
    if (token === ',' && depth === 0) items.push([]);
    else items.at(-1)?.push(token);
  }
  return items;
}

/** `statement` from its first code on: a comment is a space to Postgres. */
export function pastComments(statement: string): string {
  let at = 0;
  while (at < statement.length) {
    const noise = noiseAt(statement, at);
    if (noise?.kind.endsWith('comment') === true) at = noise.end;
    else if (/\s/.test(statement[at] ?? '')) at += 1;
    else break;
  }
  return statement.slice(at).trimEnd();
}

/** What stands between the dollar quotes of a `do` block, or `undefined` for any other statement. */
export function blockBody(statement: string): string | undefined {
  const code = pastComments(statement);
  if (!/^do[\s$]/i.test(code)) return undefined;
  const block = pastComments(code.slice(2)).replace(/^language\s+\w+\s*/i, '');
  const tag = dollarTagAt(block, 0);
  if (tag === null) return undefined;
  const end = block.indexOf(tag, tag.length);
  return block.slice(tag.length, end === -1 ? block.length : end);
}

/**
 * The label a `do` block opens with, which is how the framework's own are known in a migration's
 * text. By what the statement is and never by a search in it: the same characters in a literal, in a
 * comment or further down in somebody's own block are data.
 */
export const blockLabel = (statement: string): string | undefined =>
  /^\s*<<"([^"]+)">>/.exec(blockBody(statement) ?? '')?.[1];
