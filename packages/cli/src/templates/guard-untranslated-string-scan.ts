// The strings a `.tsx` file types where a reader sees them: the text between two tags, and a string
// that IS the value of a `{…}` child or of a spoken attribute: `{'x'}`, `{open ? 'x' : null}`,
// `{name ?? 'x'}`. The `untranslated-string` guard carries this file as its own text.
//
// One pass, forward only, over a stack of what is open. Where a `<` turns out to be no tag (a generic
// arrow's `<T>`), the pass runs again with that one refused; what cannot be read is silent.

export interface TypedString {
  /** Where the string starts, for the line a finding names. */
  readonly index: number;
  /** Where the element holding it starts. */
  readonly element: number;
  /** The tag's name, or the attribute's when the string is its value. */
  readonly name: string;
  readonly attribute: boolean;
  /** From inside `{…}`, rather than typed straight between the tags or the quotes. */
  readonly expression: boolean;
  /** As written, escapes and all; a template's `${…}` is one ellipsis. */
  readonly text: string;
}

/** `lit`: a string. `op`: what picks a value (`?`, `:`, `&&`, `||`, `??`). `x`: anything else. */
interface Token {
  readonly kind: 'lit' | 'op' | 'x';
  readonly text: string;
  readonly index: number;
}
interface Code {
  readonly kind: 'code';
  /** The attribute these braces are the value of, `''` for a child, `undefined` for a block. */
  readonly answers?: string | undefined;
  readonly tokens: Token[];
  /** Open `(` and `[`: a string inside one is an argument, never the value. */
  depth: number;
  /** A value may start here: after an operator, never after a name or a call. */
  operand: boolean;
}
interface Element {
  readonly kind: 'element';
  readonly name: string;
  readonly start: number;
  /** Between its tags, rather than still inside the opening one. */
  children: boolean;
}
interface Template {
  readonly kind: 'template';
  readonly index: number;
  text: string;
}
interface Scan {
  readonly text: string;
  readonly stack: (Code | Element | Template)[];
  readonly found: TypedString[];
  /** Each `<` an earlier pass found to be no tag. */
  readonly refused: ReadonlySet<number>;
  /** Open elements whose text is code. */
  codeText: number;
}

/** Each reads what is open at `i` and answers where to go on, or `undefined`: this is no TSX. */
type Step = number | undefined;

/** The attributes a reader sees or hears. */
const SPOKEN =
  /^(?:aria-(?:label|description|placeholder|roledescription|valuetext)|title|placeholder|alt|label)$/;
/** Elements whose text is code, input or a stylesheet, which no locale translates. */
const CODE_TEXT = /^(?:code|pre|kbd|Kbd|samp|script|style)$/;
/** Words a value follows, so a `<` or a `/` after one opens a tag or a pattern. */
const BEFORE_VALUE = /^(?:return|default|yield|await|case|else|typeof|void|in|of)$/;
const PICKS = /^(?:&&|\|\||\?\?|\?|:)$/;
/** How many `<` one file may hold that look like a tag and are none. */
const REFUSED_MAX = 10;
/** The longest name or pattern read, so a line that closes none costs no more than its length. */
const LONGEST = 200;

/** The match of a pattern at `i` exactly, or `''`. */
const at = (pattern: RegExp, text: string, i: number): string =>
  pattern.exec(text.slice(i, i + LONGEST))?.[0] ?? '';

const code = (answers?: string): Code => ({
  kind: 'code',
  answers,
  tokens: [],
  depth: 0,
  operand: true,
});

/** Past a comment or a space at `i`, or `i` itself. */
function blankEnd(text: string, i: number): number {
  if (/\s/.test(text[i] ?? '')) return i + 1;
  if (text[i] !== '/' || (text[i + 1] !== '/' && text[i + 1] !== '*')) return i;
  const line = text[i + 1] === '/';
  const end = line ? text.indexOf('\n', i) : text.indexOf('*/', i + 2);
  return end === -1 ? text.length : line ? end : end + 2;
}

/** Past a quoted string, which never runs over its line. */
function quoteEnd(text: string, from: number): number {
  let i = from + 1;
  while (i < text.length && text[i] !== text[from] && text[i] !== '\n') {
    i += text[i] === '\\' ? 2 : 1;
  }
  return Math.min(i + 1, text.length);
}

function push(code: Code, kind: Token['kind'], text: string, index: number): void {
  if (code.depth === 0) code.tokens.push({ kind, text, index });
  code.operand = kind === 'op';
}

function openElement(scan: Scan, i: number): number {
  const name = at(/^[\w.:$-]*/, scan.text, i + 1);
  const types = at(/^<(?:[^<>{}()]|<[^<>{}()]*>)*>/, scan.text, i + 1 + name.length);
  scan.stack.push({ kind: 'element', name, start: i, children: false });
  if (CODE_TEXT.test(name)) scan.codeText += 1;
  return i + 1 + name.length + types.length;
}

function closeElement(scan: Scan, { name }: Element, end: number): number {
  scan.stack.pop();
  if (CODE_TEXT.test(name)) scan.codeText -= 1;
  return end;
}

/** The braces close: each string that is what they answer. An arrow's own reader decides on its. */
function closeCode(scan: Scan, { answers, tokens }: Code): void {
  const element = scan.stack.at(-1);
  if (answers === undefined || element?.kind !== 'element') return;
  const attribute = answers !== '';
  if (!attribute && scan.codeText > 0) return;
  if (tokens.some((token) => token.text === '=>')) return;
  for (const [n, token] of tokens.entries()) {
    const [before, after] = [tokens[n - 1], tokens[n + 1]];
    const value =
      token.kind === 'lit' &&
      (before === undefined || before.kind === 'op') &&
      (after === undefined || /^(?::|\|\||\?\?)$/.test(after.text));
    if (!value) continue;
    const name = attribute ? answers : element.name;
    const { index, text } = token;
    scan.found.push({ index, element: element.start, name, attribute, expression: true, text });
  }
}

function inTemplate(scan: Scan, frame: Template, i: number): Step {
  const { text, stack } = scan;
  if (text[i] === '\\') {
    frame.text += text.slice(i, i + 2);
    return i + 2;
  }
  if (text[i] === '$' && text[i + 1] === '{') {
    frame.text += '…';
    stack.push(code());
    return i + 2;
  }
  if (text[i] !== '`') {
    frame.text += text[i];
    return i + 1;
  }
  stack.pop();
  const outer = stack.at(-1);
  if (outer?.kind === 'code') push(outer, 'lit', frame.text, frame.index);
  return i + 1;
}

function inChildren(scan: Scan, frame: Element, i: number): Step {
  const { text, stack } = scan;
  const mark = /[<>{}]/g;
  mark.lastIndex = i;
  const end = mark.exec(text)?.index ?? text.length;
  const typed = text.slice(i, end);
  if (typed.trim() !== '' && scan.codeText === 0) {
    const index = i + typed.search(/\S/);
    const { name, start: element } = frame;
    const place = { index, element, name, attribute: false, expression: false };
    scan.found.push({ ...place, text: typed });
  }
  if (text[end] === '{') {
    stack.push(code(''));
    return end + 1;
  }
  if (text[end] !== '<') return undefined;
  if (text[end + 1] !== '/') {
    return /[A-Za-z>]/.test(text[end + 1] ?? '') ? openElement(scan, end) : undefined;
  }
  const tail = text.indexOf('>', end);
  const closes = tail !== -1 && text.slice(end + 2, tail).trim() === frame.name;
  return closes ? closeElement(scan, frame, tail + 1) : undefined;
}

function inTag(scan: Scan, frame: Element, i: number): Step {
  const { text, stack } = scan;
  if (text[i] === '>') {
    frame.children = true;
    return i + 1;
  }
  if (text[i] === '/' && text[i + 1] === '>') return closeElement(scan, frame, i + 2);
  if (text[i] === '{') {
    stack.push(code());
    return i + 1;
  }
  const name = at(/^[\w:.$-]+/, text, i);
  if (name === '') return undefined;
  const equals = at(/^\s*=\s*/, text, i + name.length);
  const value = i + name.length + equals.length;
  if (equals === '') return value;
  if (text[value] === '{') {
    stack.push(code(SPOKEN.test(name) ? name : undefined));
    return value + 1;
  }
  if (text[value] !== '"' && text[value] !== "'") return undefined;
  // JSX text: no escape, and it may run over a line.
  const end = text.indexOf(text[value] ?? '"', value + 1);
  if (end === -1) return undefined;
  if (SPOKEN.test(name)) {
    const place = { index: value, element: frame.start, name, attribute: true, expression: false };
    scan.found.push({ ...place, text: text.slice(value + 1, end) });
  }
  return end + 1;
}

function inCode(scan: Scan, frame: Code, i: number): Step {
  const { text, stack } = scan;
  const ch = text[i] ?? '';
  const next = text[i + 1] ?? '';
  if (ch === "'" || ch === '"') {
    const end = quoteEnd(text, i);
    push(frame, 'lit', text.slice(i + 1, end - 1), i);
    return end;
  }
  if (ch === '`') {
    stack.push({ kind: 'template', index: i, text: '' });
    return i + 1;
  }
  if (ch === '}') {
    // One with nothing open is the file's own: a stray character, and the bottom frame stays.
    if (stack.length === 1) return i + 1;
    stack.pop();
    closeCode(scan, frame);
    return i + 1;
  }
  if (ch === ')' || ch === ']') {
    frame.depth = Math.max(0, frame.depth - 1);
    frame.operand = false;
    return i + 1;
  }
  const generic = ch === '<' && at(/^<[\w$]+\s*(?:,|extends\s)/, text, i) !== '';
  if (ch === '<' && frame.operand && /[A-Za-z>]/.test(next) && !generic && !scan.refused.has(i)) {
    push(frame, 'x', '<', i);
    return openElement(scan, i);
  }
  const pattern = ch === '/' && frame.operand;
  const word =
    (pattern ? at(/^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/[\\\n])+\//, text, i) : '') ||
    at(/^(?:[\w$]+|&&|\|\||\?\?|=>|\?\.|<\/)/, text, i) ||
    ch;
  push(frame, PICKS.test(word) ? 'op' : 'x', word, i);
  if (ch === '(' || ch === '[') frame.depth += 1;
  if (ch === '{') stack.push(code());
  // A lone `>` closes a type's arguments, a `.` names a member, and a pattern is a value itself.
  frame.operand = /[\w$]$/.test(word)
    ? BEFORE_VALUE.test(word)
    : !/^(?:>|\?\.|\.|<\/|\/.+\/)$/s.test(word);
  return i + word.length;
}

/** One pass: what it found, or the start of the first tree of elements that never closed. */
function pass(text: string, refused: ReadonlySet<number>): readonly TypedString[] | number {
  const scan: Scan = { text, stack: [code()], found: [], refused, codeText: 0 };
  let i: Step = 0;
  while (i !== undefined && i < text.length) {
    const frame = scan.stack.at(-1) ?? code();
    if (frame.kind === 'template') i = inTemplate(scan, frame, i);
    else if (frame.kind === 'element' && frame.children) i = inChildren(scan, frame, i);
    else {
      const past = blankEnd(text, i);
      if (past > i) i = past;
      else i = frame.kind === 'element' ? inTag(scan, frame, i) : inCode(scan, frame, i);
    }
  }
  const root = scan.stack.findLastIndex(
    (frame, n) => frame.kind === 'element' && scan.stack[n - 1]?.kind !== 'element',
  );
  const element = scan.stack[root];
  return element?.kind === 'element' ? element.start : scan.found;
}

/** A word of a language, with the punctuation round it: never `USD`, `createdAt`, `en-US` or `/path`. */
const WORD = /^["'(«‘“]*(\p{L}[\p{L}\p{M}'’-]*[\p{L}\p{M}])[.,;:!?)"'»’”…]*$/u;
const NO_WORD = /^[\p{Lu}-]+$|\p{Ll}\p{Lu}|^\p{Ll}[^-]*-/u;
/** Alone: a unit (`kg`, `rem`), or a value spelled as code spells it. */
const NO_COPY = /^(?:\p{Ll}{1,3}|true|false|null|undefined)$/u;

/**
 * Whether a string reads as words: two of them, or one long enough to be no unit (`5 min`). Alone, a
 * word counts, except a lower-case one handed to a component or an attribute: a name, as `check` is.
 */
export function isCopy(text: string, { name, attribute }: TypedString): boolean {
  const plain = text.replace(/\\u\{?[\da-fA-F]+\}?|\\x[\da-fA-F]{2}|\\[nrtbfv0\n]/g, ' ');
  const tokens = plain.replace(/\\(.)/g, '$1').trim().split(/\s+/);
  const words = tokens
    .map((token) => WORD.exec(token)?.[1] ?? '')
    .filter((word) => word !== '' && !NO_WORD.test(word));
  if (tokens.length > 1) return words.length > 1 || words.some((word) => word.length > 3);
  const handed = attribute || /^\p{Lu}|\./u.test(name);
  return words.some((word) => !NO_COPY.test(word) && (!handed || !/^\p{Ll}/u.test(word)));
}

/** Every string a reader sees that `text` types; none when the file cannot be read as TSX. */
export function typedStrings(text: string): readonly TypedString[] {
  const refused = new Set<number>();
  while (refused.size < REFUSED_MAX) {
    const result = pass(text, refused);
    if (typeof result !== 'number') return result;
    refused.add(result);
  }
  return [];
}
