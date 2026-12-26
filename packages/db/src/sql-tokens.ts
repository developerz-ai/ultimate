// Single responsibility: one SQL statement as the words it is made of, for whoever reads a name, a
// type or an argument list off it. Built on `sql-scan.ts`, which says where a comment, a literal, a
// quoted name and a dollar-quoted body end; what a rail makes of the words is its own.

import { dollarTagAt, foldIdentifier, noiseAt } from './sql-scan';

/**
 * Words, quoted identifiers and punctuation, with comments, literals and dollar bodies gone. Why
 * not `stripSqlNoise`, which `destructive.ts` reads: it blanks a quoted identifier too, and these
 * readers have to say WHICH name.
 */
export function tokensOf(statement: string): readonly string[] {
  let text = '';
  let index = 0;
  while (index < statement.length) {
    const noise = noiseAt(statement, index);
    if (noise === null) {
      text += statement[index];
      index += 1;
      continue;
    }
    if (noise.kind === 'identifier') text += statement.slice(index, noise.end);
    else text += noise.kind.endsWith('comment') ? ' ' : " '' ";
    index = noise.end;
  }
  return text.match(/"(?:[^"]|"")*"|[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|\S/g) ?? [];
}

export const isWord = (lexeme: string | undefined, word: string): boolean =>
  lexeme !== undefined && !lexeme.startsWith('"') && lexeme.toLowerCase() === word;

/** What Postgres folds a token to: a quoted one keeps its case, a bare one lowers. */
export const nameOf = (token: string): string =>
  token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : foldIdentifier(token);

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

/**
 * The label a `do` block opens with, which is how the framework's own are known in a migration's
 * text. By what the statement is and never by a search in it: the same characters in a literal, in a
 * comment or further down in somebody's own block are data.
 */
export function blockLabel(statement: string): string | undefined {
  const code = pastComments(statement);
  if (!/^do[\s$]/i.test(code)) return undefined;
  const block = pastComments(code.slice(2));
  const tag = dollarTagAt(block, 0);
  return tag === null ? undefined : /^\s*<<"([^"]+)">>/.exec(block.slice(tag.length))?.[1];
}
