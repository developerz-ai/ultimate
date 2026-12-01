// The commands of a shell script, for a reader matching operators in it: quoted text, comments,
// escaped characters and heredoc bodies blanked, the code of a `$( … )` or a backtick substitution
// kept wherever it sits, a double-quoted string included. One pass, linear in the script.

type Quote = 'code' | 'double';

/** An open substitution: what closes it, the quote state it returns to, and its `(` depth. */
interface Frame {
  readonly kind: '$(' | '`';
  readonly returnTo: Quote;
  depth: number;
}

interface Heredoc {
  readonly delimiter: string;
  /** `<<-`: the closing line may be indented with tabs. */
  readonly tabs: boolean;
}

/** A character that ends a word, so a `#` after it opens a comment. */
const BOUNDARY = /[\s;&|(){}]/;
const HEREDOC = /<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z0-9_]+))/y;

/** Past the heredoc bodies that open on the line ending at `newline`: the index of the last `\n`. */
function skipBodies(script: string, newline: number, pending: readonly Heredoc[]): number {
  let at = newline;
  for (const body of pending) {
    for (;;) {
      const end = script.indexOf('\n', at + 1);
      const line = script.slice(at + 1, end === -1 ? script.length : end);
      at = end === -1 ? script.length : end;
      if ((body.tabs ? line.replace(/^\t+/, '') : line) === body.delimiter || end === -1) break;
    }
  }
  return at;
}

/**
 * A quoted word becomes `_`, one word, so `| "grep" head` keeps `head` an argument; an escaped
 * character becomes `_` too, so `\|` is no operator; a line continuation stays `\` and newline.
 */
export function shellCode(script: string): string {
  let out = '';
  const frames: Frame[] = [];
  let pending: Heredoc[] = [];
  let state: Quote | 'single' = 'code';
  for (let at = 0; at < script.length; at += 1) {
    const char = script.charAt(at);
    const next = script.charAt(at + 1);
    const top = frames.at(-1);
    if (state === 'single') {
      if (char === "'") state = 'code';
      continue;
    }
    if (char === '\\') {
      if (state === 'code') out += next === '\n' ? '\\\n' : '_';
      at += 1;
      continue;
    }
    if (char === '$' && next === '(') {
      frames.push({ kind: '$(', returnTo: state, depth: 0 });
      state = 'code';
      out += ' ';
      at += 1;
      continue;
    }
    if (char === '`') {
      if (top?.kind === '`') {
        frames.pop();
        state = top.returnTo;
      } else {
        frames.push({ kind: '`', returnTo: state, depth: 0 });
        state = 'code';
      }
      out += ' ';
      continue;
    }
    if (state === 'double') {
      if (char === '"') state = 'code';
      continue;
    }
    if (char === ')' && top?.kind === '$(' && top.depth === 0) {
      frames.pop();
      state = top.returnTo;
      out += ' ';
      continue;
    }
    if (char === '(' && top !== undefined) top.depth += 1;
    if (char === ')' && top !== undefined) top.depth -= 1;
    if (char === "'" || char === '"') {
      state = char === "'" ? 'single' : 'double';
      out += '_';
      continue;
    }
    if (char === '#' && (at === 0 || BOUNDARY.test(script.charAt(at - 1)))) {
      while (at + 1 < script.length && script.charAt(at + 1) !== '\n') at += 1;
      continue;
    }
    if (char === '<' && next === '<' && script.charAt(at + 2) !== '<') {
      HEREDOC.lastIndex = at;
      const heredoc = HEREDOC.exec(script);
      if (heredoc !== null) {
        const delimiter = heredoc[2] ?? heredoc[3] ?? heredoc[4] ?? '';
        pending.push({ delimiter, tabs: heredoc[1] === '-' });
        out += '<<_';
        at = HEREDOC.lastIndex - 1;
        continue;
      }
    }
    if (char === '\n' && pending.length > 0) {
      out += '\n';
      at = skipBodies(script, at, pending);
      pending = [];
      out += '\n';
      continue;
    }
    out += char;
  }
  return out;
}
