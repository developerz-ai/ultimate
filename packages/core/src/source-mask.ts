// Reading TypeScript source without a parser: comments — and optionally string contents — replaced
// by spaces, newlines kept so line numbers survive.
//
// Moved here from `@ultimat3/cli`'s `ts-scan.ts` on 2026-09-05 because `@ultimat3/i18n`'s key
// extractor (tier 1) needed exactly this and could not import a tier-5 package: a `// … t('…')` in
// a comment was a phantom key `x i18n sync` would have written as `"…": "⟦…⟧"`. One masking
// implementation, at the tier every scanner can reach.

// `ReadonlySet`, so a consumer cannot mutate what every scan reads.
export const QUOTES: ReadonlySet<string> = new Set(["'", '"', '`']);
const WORD = /[\w$]/;
const SPACE = /\s/;

/** After one of these words a `/` opens a regex; after any other identifier it divides. */
const REGEX_AFTER_WORDS = new Set(
  'await case delete do else in instanceof new of return throw typeof void yield'.split(' '),
);

/**
 * Index just past the closing quote of the literal opening at `from`, or `from + 1` when a `'`/`"`
 * does not close on its own line — which makes it text, not a literal. Only a template literal may
 * span a newline, so the apostrophe in `<p>Don't panic</p>` is JSX text; read as an opener it ran
 * forward to the next `'` in the FILE (the next `fix:` line) and blanked every declaration between,
 * silently emptying the `errors` gate for the whole file. Same rule `endOfRegex` applies to a `/`.
 * An escaped newline is still a continuation: the escape is consumed before the line test.
 */
export function endOfLiteral(text: string, from: number): number {
  const quote = text[from] as string;
  const spansLines = quote === '`';
  for (let i = from + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === quote) return i + 1;
    else if (spansLines && text[i] === '$' && text[i + 1] === '{')
      i = endOfInterpolation(text, i + 2) - 1;
    else if (!spansLines && text[i] === '\n') return from + 1;
  }
  return spansLines ? text.length : from + 1;
}

/**
 * Index just past the `}` closing a template's `${` whose body starts at `from`. The body is CODE:
 * braces nest, and a string or a template inside it is skipped whole — a nested template's backtick
 * read as the outer one's close desynced every literal after it, and `scripts/guards-doc.ts` lost
 * every `code:` below the nesting to the gate. Comments in the body are skipped the same way.
 */
function endOfInterpolation(text: string, from: number): number {
  let depth = 1;
  let i = from;
  while (i < text.length) {
    const ch = text[i] as string;
    // A regex before the comment test: in `${p.replace(/^\//, '')}` the `\//` is the regex's own
    // escaped slash and its close, and read as a `//` comment it swallowed the `}` and the closing
    // backtick — every declaration below masked as template text (`admin/src/errors.ts` hid one).
    if (ch === '/' && opensRegex(text, i, lastBefore(text, i, from), from)) i = endOfRegex(text, i);
    else if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const line = text[i + 1] === '/';
      const end = line ? text.indexOf('\n', i) : text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : line ? end : end + 2;
    } else if (QUOTES.has(ch)) i = endOfLiteral(text, i);
    else if (ch === '{') {
      depth += 1;
      i += 1;
    } else if (ch === '}') {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
    } else i += 1;
  }
  return text.length;
}

/**
 * Whether the `/` at `at` opens a regex rather than divides — the call no scanner without a parser
 * avoids. A regex cannot follow what ends an expression: an identifier that is not one of the words
 * above, a number, `)`, `]`, a string's closing quote. Every other position is an operator's and
 * opens one; `</` and `/>` are JSX delimiters; `//` and `/*` open comments. `last` is the last
 * character of code before it, comments not counted, or below `floor` where there is none: the
 * file's start, or inside a `${}` the placeholder's own, which is an operator position.
 */
function opensRegex(text: string, at: number, last: number, floor = 0): boolean {
  if (text[at + 1] === '>' || text[at + 1] === '/' || text[at + 1] === '*') return false;
  if (last < floor) return true;
  const ch = text[last] as string;
  if (ch === '<' || ch === ')' || ch === ']' || QUOTES.has(ch)) return false;
  if (!WORD.test(ch)) return true;
  let start = last;
  while (start >= floor && WORD.test(text[start] as string)) start -= 1;
  return REGEX_AFTER_WORDS.has(text.slice(start + 1, last + 1));
}

/** The last character in `[floor, at)` that is not whitespace, or `floor - 1`. */
function lastBefore(text: string, at: number, floor: number): number {
  let i = at - 1;
  while (i >= floor && SPACE.test(text[i] as string)) i -= 1;
  return i;
}

/**
 * Index just past the closing `/` of the regex opening at `from`, or `from + 1` when it does not
 * close on its own line — a literal may not span one, so an unterminated candidate was a division
 * or a JSX delimiter after all. A `/` inside a `[…]` class does not close the literal.
 */
function endOfRegex(text: string, from: number): number {
  let inClass = false;
  let escaped = false;
  for (let i = from + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n') break;
    if (escaped) escaped = false;
    else if (ch === '\\') escaped = true;
    else if (inClass) inClass = ch !== ']';
    else if (ch === '[') inClass = true;
    else if (ch === '/') return i + 1;
  }
  return from + 1;
}

/** `text` with every character but the newlines a space: per UTF-16 unit, so offsets hold. */
const spaces = (text: string): string =>
  text.includes('\n')
    ? text
        .split('\n')
        .map((line) => ' '.repeat(line.length))
        .join('\n')
    : ' '.repeat(text.length);

/**
 * Comments — and optionally string contents — replaced by spaces, newlines kept so line numbers
 * survive and quote delimiters kept so the caller can still find where a literal starts and ends.
 * A regex body is masked the same way: `/(['"`])/` holds three quotes that delimit nothing, and
 * reading one as an opening quote desyncs every literal after it.
 *
 * The answer is joined from slices of `text`, one per region, so every index is a UTF-16 unit of the
 * input and an astral character (`piñata 🎉`) moves nothing. An array of single characters gave the
 * same answer and was most of the CPU of every guard that reads a mask.
 */
function blankRegions(text: string, strings: boolean): string {
  let out = '';
  /** Everything before it is in `out`. */
  let copied = 0;
  /** The last character of code so far, comments not counted: what a `/` is judged by. */
  let last = -1;
  /** Just past the last comment, literal or regex: code since then is unread by `last`. */
  let since = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    // `"`, `'`, `/` and a backtick: nothing else opens a comment, a literal or a regex.
    if (code !== 47 && code !== 39 && code !== 34 && code !== 96) {
      i += 1;
      continue;
    }
    const seen = lastBefore(text, i, since);
    if (seen >= since) last = seen;
    let end = i + 1;
    if (code === 47 && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const line = text[i + 1] === '/';
      const close = line ? text.indexOf('\n', i) : text.indexOf('*/', i + 2);
      end = close === -1 ? text.length : line ? close : close + 2;
      out += text.slice(copied, i) + spaces(text.slice(i, end));
      copied = end;
    } else {
      // Not code: a regex body or a literal. `end === i + 1` blanks nothing and steps one char.
      if (code !== 47) end = endOfLiteral(text, i);
      else if (opensRegex(text, i, last)) end = endOfRegex(text, i);
      if (strings && end - 1 > i + 1) {
        out += text.slice(copied, i + 1) + spaces(text.slice(i + 1, end - 1));
        copied = end - 1;
      }
      last = end - 1;
    }
    since = end;
    i = end;
  }
  return out + text.slice(copied);
}

/**
 * Held units per memo — key plus answer, twice the input — past which it is dropped whole: about
 * 190 MB of RSS. Measured 2026-11-03 on the `errors` step, user CPU / RSS: no memo 32.2 s /
 * 0.7 GB; 32M 21.9 s, too small for the step's working set; 64M 16.5-16.9 s / 0.89-1.15 GB;
 * 128M 15.8 s / 1.14 GB.
 */
export const MASK_MEMO_CAP = 64 * 1024 * 1024;

/**
 * `mask` memoised on its input text. Every guard of the `errors` step re-masked every file: 74,031
 * masks for 11,298 distinct inputs, 42% of its CPU. Cleared whole and not LRU, because a guard
 * walks every file in order and an LRU smaller than the corpus misses on every call.
 */
export function memoText(
  mask: (text: string) => string,
  cap = MASK_MEMO_CAP,
): (text: string) => string {
  const memo = new Map<string, string>();
  let held = 0;
  return (text) => {
    const known = memo.get(text);
    if (known !== undefined) return known;
    const out = mask(text);
    // Key and answer are both held: twice the input, about 2.9 B of RSS per unit measured.
    if (held + 2 * text.length > cap) {
      memo.clear();
      held = 0;
    }
    memo.set(text, out);
    held += 2 * text.length;
    return out;
  };
}

/** Comments gone, string literals intact — what a scan for declared codes or `t()` keys reads. */
export const stripComments = memoText((text) => blankRegions(text, false));

/** Comments and string contents gone, delimiters kept — what a scan for code structure reads. */
export const maskLiterals = memoText((text) => blankRegions(text, true));
