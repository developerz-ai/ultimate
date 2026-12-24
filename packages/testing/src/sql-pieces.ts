// One SQL text cut into its words, quoted names, values and marks as Postgres' own scanner cuts it, for
// a reader that has to place each (`users-statement.ts`). A synchronous scanner: forward only.

export interface SqlPiece {
  /** `word`: bare, lowercased. `name`: quoted, as written. `value`: a string. `mark`: one character. */
  readonly kind: 'word' | 'name' | 'value' | 'mark';
  readonly text: string;
}

/**
 * Forward only, and an unclosed string, name or comment runs to the end. A comment is dropped, and a
 * `--` one ends at a lone `\r` too, as it does in Postgres. `1` and `$1` are values.
 */
const PIECE =
  /\s+|--[^\n\r]*|(?<comment>\/\*)|(?<value>'(?:[^']|'')*(?:'|$)|\$\d+|\d[\d.]*)|"(?<name>[^"]*)(?:"|$)|(?<dollar>\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$)|(?<word>[\p{L}_][\p{L}\p{N}_$]*)|(?<mark>.)/suy;

/** Past the block comment opened at `from`: they nest in Postgres. */
function commentEnd(text: string, from: number): number {
  let depth = 0;
  for (let at = from; at < text.length; at += 1) {
    const two = text.slice(at, at + 2);
    if (two === '/*') depth += 1;
    else if (two === '*/') depth -= 1;
    else continue;
    at += 1;
    if (depth === 0) return at + 1;
  }
  return text.length;
}

/** `unread`: what stopped the reading, a string or a name with rules of its own (`e'…'`, `U&"…"`). */
export function sqlPieces(text: string): {
  readonly pieces: readonly SqlPiece[];
  readonly unread?: string;
} {
  const pieces: SqlPiece[] = [];
  let at = 0;
  while (at < text.length) {
    PIECE.lastIndex = at;
    const match = PIECE.exec(text);
    if (match === null) return { pieces, unread: text.slice(at, at + 1) };
    const { comment, value, name, dollar, word, mark } = match.groups ?? {};
    at += match[0].length;
    if (comment !== undefined) at = commentEnd(text, at - 2);
    else if (dollar !== undefined) {
      const end = text.indexOf(dollar, at);
      at = end === -1 ? text.length : end + dollar.length;
      pieces.push({ kind: 'value', text: '' });
    } else if (name !== undefined) pieces.push({ kind: 'name', text: name });
    else if (word !== undefined) {
      const quote = /^(?:'|&["'])/.exec(text.slice(at, at + 2));
      if (quote !== null) return { pieces, unread: `${word.toLowerCase()}${quote[0]}` };
      pieces.push({ kind: 'word', text: word.toLowerCase() });
    } else if (mark !== undefined) pieces.push({ kind: 'mark', text: mark });
    else if (value !== undefined) pieces.push({ kind: 'value', text: '' });
  }
  return { pieces };
}
