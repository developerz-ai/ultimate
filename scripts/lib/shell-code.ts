// The commands of a shell script, for a reader matching operators in it: quoted text, comments,
// escapes, arithmetic and heredoc bodies blanked; each `$( … )` or backtick substitution's code
// kept on lines of its own, wherever it sits, a double-quoted string or an expandable heredoc body
// included. One pass over the script, linear in its length.

type Quote = 'code' | 'double';

/** An open substitution or arithmetic: what closes it, the state it returns to, its depths. */
interface Frame {
  readonly kind: '$(' | '`' | '$((';
  readonly returnTo: Quote;
  depth: number;
  /** Open `case … esac` blocks: a pattern's `)` closes nothing. */
  cases: number;
}

interface Heredoc {
  readonly delimiter: string;
  /** `<<-`: the closing line may be indented with tabs. */
  readonly tabs: boolean;
  /** An unquoted delimiter: the body expands, so its substitutions run. */
  readonly expands: boolean;
}

/** A character that ends a word, so a `#` after it opens a comment (`$#`, `${#a}` do not). */
const BOUNDARY = /[\s;&|()]/;
/** `<<` or `<<-`, then the delimiter word: quoted parts, escapes and plain characters. */
const HEREDOC = /<<(-?)[ \t]*((?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()'"\\])+)/y;
/** A quoted word whose quotes only spell it (`"head"`, `head''`): what it means, unquoted. */
const PLAIN = /^[A-Za-z0-9_./-]*$/;
const WORD_AT = /[A-Za-z_]+/y;

function wordAt(script: string, at: number): string {
  if (at > 0 && /[A-Za-z0-9_]/.test(script.charAt(at - 1))) return '';
  WORD_AT.lastIndex = at;
  return WORD_AT.exec(script)?.[0] ?? '';
}

/** The heredoc bodies opening on the line ending at `newline`: their code, and where they end. */
function bodies(
  script: string,
  newline: number,
  pending: readonly Heredoc[],
): { readonly code: string; readonly end: number } {
  let at = newline;
  let code = '';
  for (const body of pending) {
    const lines: string[] = [];
    for (;;) {
      const end = script.indexOf('\n', at + 1);
      const line = script.slice(at + 1, end === -1 ? script.length : end);
      at = end === -1 ? script.length : end;
      if ((body.tabs ? line.replace(/^\t+/, '') : line) === body.delimiter || end === -1) break;
      lines.push(line);
    }
    // An expandable body is double-quoted text with its own quotes as plain characters.
    if (body.expands) code += shellCode(`"${lines.join('\n').replaceAll('"', ' ')}"`);
  }
  return { code, end: at };
}

/**
 * A quoted word that only spells a plain word becomes that word (`"head"` is `head`); any other
 * becomes `_`, so `| "grep" head` keeps `head` an argument; an escaped character becomes `_`; a
 * line continuation stays `\` and a newline.
 */
export function shellCode(script: string): string {
  let out = '';
  const frames: Frame[] = [];
  let pending: Heredoc[] = [];
  let state: Quote | 'single' = 'code';
  /** Where the open quote began, in the script and in `out`. */
  let quoteAt = 0;
  let quoteOut = 0;
  const closeQuote = (at: number): void => {
    const content = script.slice(quoteAt + 1, at);
    if (PLAIN.test(content)) out += content;
    else if (out.length === quoteOut) out += '_';
    state = 'code';
  };
  for (let at = 0; at < script.length; at += 1) {
    const char = script.charAt(at);
    const next = script.charAt(at + 1);
    const top = frames.at(-1);
    if (state === 'single') {
      if (char === "'") closeQuote(at);
      continue;
    }
    if (char === '\\') {
      if (state === 'code' && top?.kind !== '$((') out += next === '\n' ? '\\\n' : '_';
      at += 1;
      continue;
    }
    if (char === '$' && next === '(') {
      const arithmetic = script.charAt(at + 2) === '(';
      frames.push({ kind: arithmetic ? '$((' : '$(', returnTo: state, depth: 0, cases: 0 });
      state = 'code';
      out += arithmetic ? '_' : '_\n';
      at += arithmetic ? 2 : 1;
      continue;
    }
    if (char === '`') {
      if (top?.kind === '`') {
        frames.pop();
        state = top.returnTo;
        out += '\n';
      } else {
        frames.push({ kind: '`', returnTo: state, depth: 0, cases: 0 });
        state = 'code';
        out += '_\n';
      }
      continue;
    }
    if (state === 'double') {
      if (char === '"') closeQuote(at);
      continue;
    }
    if (top?.kind === '$((') {
      // Arithmetic: `|` is a bitwise or. Only a `$(` inside it (above) runs a command.
      if (char === '(') top.depth += 1;
      if (char === ')' && top.depth > 0) top.depth -= 1;
      else if (char === ')' && next === ')') {
        frames.pop();
        state = top.returnTo;
        at += 1;
      }
      continue;
    }
    const word = top === undefined ? '' : wordAt(script, at);
    if (word === 'case' && top !== undefined) top.cases += 1;
    if (word === 'esac' && top !== undefined) top.cases -= 1;
    if (char === ')' && top?.kind === '$(' && top.depth === 0 && top.cases === 0) {
      frames.pop();
      state = top.returnTo;
      out += '\n';
      continue;
    }
    if (char === '(' && top !== undefined) top.depth += 1;
    if (char === ')' && top !== undefined && top.depth > 0) top.depth -= 1;
    if (char === "'" || char === '"') {
      state = char === "'" ? 'single' : 'double';
      quoteAt = at;
      quoteOut = out.length;
      continue;
    }
    if (char === '#' && (at === 0 || BOUNDARY.test(script.charAt(at - 1)))) {
      while (at + 1 < script.length && script.charAt(at + 1) !== '\n') at += 1;
      continue;
    }
    if (char === '<' && next === '<' && script.charAt(at + 2) === '<') {
      out += '<<<';
      at += 2;
      continue;
    }
    if (char === '<' && next === '<') {
      HEREDOC.lastIndex = at;
      const heredoc = HEREDOC.exec(script);
      if (heredoc !== null) {
        const raw = heredoc[2] ?? '';
        pending.push({
          delimiter: raw.replace(/['"\\]/g, ''),
          tabs: heredoc[1] === '-',
          expands: !/['"\\]/.test(raw),
        });
        out += '<<_';
        at = HEREDOC.lastIndex - 1;
        continue;
      }
    }
    if (char === '\n' && pending.length > 0) {
      const read = bodies(script, at, pending);
      out += `\n${read.code}\n`;
      at = read.end;
      pending = [];
      continue;
    }
    out += char;
  }
  return out;
}
