// Where a test puts an upper limit on, or into an error message, a difference of two `Date.now()`:
// the test preload freezes that clock, so the difference is 0 where the file never moves it. The
// `frozen-clock-limit` guard carries this file as its own text, so it imports nothing.
//
// Two passes, each forward only: the text with everything that is not code blanked, then its words
// and brackets in file order, so a name means what it was last bound to.

export interface FrozenElapsed {
  /** Where the difference starts, for the line a finding names. */
  readonly index: number;
  /** As the file writes it: `Date.now() - started`, or the name that holds it. */
  readonly text: string;
  readonly use: 'limit' | 'message';
}

/** What a `/` opens a pattern after; after a name, a `)` or a `}` it divides. */
const BEFORE_PATTERN = /[(,=:[!&|?{;+*%~^>]/;
/** The words no value ends in, so a `/` after one opens a pattern too: `return /x/`. */
const WORD_BEFORE =
  /(?<![\w$.])(?:return|typeof|instanceof|case|in|of|do|else|void|delete|throw|new|await|yield)\s*$/;
const WORD_BEFORE_MAX = 40;
const PATTERN = /^\/(?![/*>])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\//;
/** The longest pattern read, so a line full of `/` that closes none costs no more than its length. */
const PATTERN_MAX = 200;

/**
 * The code alone, at its own offsets: comments, strings and patterns blanked, a template's `${…}`
 * kept with its braces. A quote and a pattern end at their line, so a misread one never outlives it.
 */
export function codeOf(text: string): string {
  const out: string[] = [];
  /** Per open `${`, how many `{` are open inside it. */
  const holes: number[] = [];
  let kept = 0;
  let i = 0;
  let before = ';';
  const blankTo = (end: number): void => {
    const to = Math.min(end, text.length);
    out.push(text.slice(kept, i), text.slice(i, to).replaceAll(/[^\n]/g, ' '));
    kept = to;
    i = to;
  };
  /** From inside a template at `from`: past the backtick that ends it, or the `${` of its next hole. */
  const template = (from: number): void => {
    let end = from;
    while (end < text.length && text[end] !== '`' && !text.startsWith('${', end)) {
      end += text[end] === '\\' ? 2 : 1;
    }
    const hole = text[end] === '$';
    blankTo(hole ? end : end + 1);
    if (!hole) return;
    holes.push(0);
    i += 2;
  };
  while (i < text.length) {
    const ch = text[i] ?? '';
    const next = text[i + 1];
    if (ch === '/' && (next === '/' || next === '*')) {
      const end = next === '/' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2);
      blankTo(end === -1 ? text.length : next === '/' ? end : end + 2);
      continue;
    }
    const opens =
      ch === '/' &&
      (BEFORE_PATTERN.test(before) ||
        WORD_BEFORE.test(text.slice(Math.max(0, i - WORD_BEFORE_MAX), i)));
    const pattern = opens ? PATTERN.exec(text.slice(i, i + PATTERN_MAX))?.[0] : undefined;
    if (pattern !== undefined) blankTo(i + pattern.length);
    else if (ch === '`') template(i + 1);
    else if (ch === "'" || ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== ch && text[end] !== '\n') {
        end += text[end] === '\\' ? 2 : 1;
      }
      blankTo(end + 1);
    } else {
      i += 1;
      const open = holes.at(-1);
      if (open !== undefined && ch === '{') holes[holes.length - 1] = open + 1;
      else if (open !== undefined && ch === '}') {
        if (open > 0) holes[holes.length - 1] = open - 1;
        else {
          holes.pop();
          template(i);
        }
      }
    }
    if (!/\s/.test(ch)) before = ch;
  }
  out.push(text.slice(kept));
  return out.join('');
}

/** What every finding needs: most tests never read the clock, and are never scanned. */
const READS_CLOCK = /\bDate\s*\.\s*now\b/;
/** `Date.now()`, an arrow, a bracket, a comma or a `;`, or a name with the dot before it. */
const EVENT =
  /(?<![\w$.])Date\s*\.\s*now\s*\(\s*\)|=>|[([{]|[)\]},;]|(\??\.\s*)?([A-Za-z_$][\w$]*)/g;
const MINUS = /\s*-\s*([A-Za-z_$][\w$]*)(?![\w$.([])/y;
const BINDS = /\s*(?::\s*number\s*)?=(?![=>])\s*/y;
/** What follows a name where a function takes it: `started: number`, `(started) =>`. */
const PARAMETER = /\s*(?:(?:\?\s*)?:\s*number\b|\)\s*=>)/y;
/** What makes a fresh reading something else: `Date.now() + 5_000` is a deadline. */
const OPERATOR = /\s*[-+*/%.<>=?]/y;
/** The comparison after a value, past the `)` around it and a change of unit. */
const COMPARED = /(?:[\s)]|[*/]\s*[\w.]+)*([<>])=?(?![<>=])/y;
const UPPER = /\s*\.\s*(?:toBeLessThan(?:OrEqual)?|not\s*\.\s*toBeGreaterThan(?:OrEqual)?)\s*\(/y;
/** A bracket that hands its value on as it is: a grouping, a rounding, a cast. */
const THROUGH = /^(?:Math\.\w+|Number|String)?$/;
const MESSAGE = /(?:^|\.)(?:unreachable|fail)$|Error$/;
/** Its first argument runs in the browser, whose clock nothing froze: a method, `page.evaluate(`. */
const BROWSER = /\.evaluate\w*$/;
/** Hands the wall clock back, for a scope or for good: a difference there is time that passed. */
const REAL_CLOCK = /(?:^|\.)(?:realClock|restoreDeterminism)$/;
/** A call that moves the test's clock, or puts another there: what a limit is on is not in the text. */
const MOVES_CLOCK =
  /(?<![\w$])(?:(?:advanceClock|advanceTimersByTime|clock\s*\??\.\s*(?:advance|set)|installDeterminism|setFrozenClock|setSystemTime|useFakeTimers|withFrozenClock)\s*(?:\?\.\s*)?\(|spyOn\(Date\b|Date\.now\s*=(?!=))/;
/** Another name a file gives it: `import { advanceClock as tick }`. */
const RENAMED = /\badvanceClock\s+as\s+([\w$]+)/;
/** The callee alone, between `using _real =` and its `(`: the block it stands in ends it. */
const CALLEE = /^[\w$.\s]*$/;
/** What declares a name for its block alone; any other `=` writes the one that is there. */
const DECLARES = /^(?:const|let|using)$/;
/** What may stand between `took =` and the difference it holds. */
const WRAPPED = /^(?:[\s(]|Math\s*\.\s*\w+)*$/;
const WRAPPED_MAX = 60;

/** One open bracket, and what it is inside of: asked per difference, so inherited, never walked. */
interface Frame {
  /** The call a value here is an argument of, through what hands it on. */
  readonly call: string;
  /** The `expect(` whose value it is; `past` its first argument, what follows is its message. */
  readonly expects: { held?: Omit<FrozenElapsed, 'use'>; past?: true } | undefined;
  readonly message: boolean;
  readonly browser: boolean;
  /** The clock is a real one in here: the browser's, or `realClock()`'s from its line on. */
  live: boolean;
  /** For a `{`: what the names it declares, or its function takes, were outside of it. */
  readonly outside: Map<string, Held | undefined>;
}

/** What a name holds: a `Date.now()`, a difference of two, or `advanceClock` under another name. */
type Held = 'instant' | 'elapsed' | 'mover';

/** What stands between a word and what is written after it, a `?.(`'s dot too. Read once per word. */
const SPACE = /\s*(?:\?\.\s*(?=\())?/y;

const sticky = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** The frame a bracket opens; `name` is the call a `(` belongs to, `''` for a grouping. */
function framed(bracket: string, name: string, outer: Frame | undefined): Frame {
  const through = bracket === '(' && THROUGH.test(name);
  const own = bracket === '(' && !through;
  const browser = BROWSER.test(name);
  return {
    call: through ? (outer?.call ?? '') : name,
    expects: through ? outer?.expects : name === 'expect' ? {} : undefined,
    message: own ? MESSAGE.test(name) : (outer?.message ?? false),
    browser,
    live: browser || (outer?.live ?? false),
    outside: new Map(),
  };
}

/**
 * Every upper limit on a frozen difference, and every error message that states one, in file order.
 * None where the file moves the clock, or takes the real one for more than a block.
 */
export function frozenElapsed(
  source: string,
  memo?: (blank: (text: string) => string, text: string) => string,
): readonly FrozenElapsed[] {
  if (!READS_CLOCK.test(source)) return [];
  const code = memo?.(codeOf, source) ?? codeOf(source);
  if (MOVES_CLOCK.test(code)) return [];
  const found: FrozenElapsed[] = [];
  const renamed = RENAMED.exec(code)?.[1];
  const held = new Map<string, Held>(renamed === undefined ? [] : [[renamed, 'mover']]);
  const frames: { readonly frame: Frame; readonly own: boolean; readonly block: boolean }[] = [];
  /** The open `{` alone, innermost last: where a declared name lives. */
  const blocks: Frame[] = [];
  /** The last word, and where the first thing after it stands. */
  let word = { name: '', next: 0 };
  const read = (name: string, end: number): void => {
    sticky(SPACE, code, end);
    word = { name, next: SPACE.lastIndex };
  };
  let binding = { name: '', from: -1, using: false };
  /**
   * The functions that are open, innermost last, each `depth` brackets in, with what the names it takes
   * were outside of it: until its `{` opens, which puts them back, or the expression behind its `arrow`
   * ends.
   */
  const taken: { readonly depth: number; were: Map<string, Held | undefined>; arrow?: true }[] = [];
  const putBack = (were: ReadonlyMap<string, Held | undefined> = new Map()): void => {
    for (const [name, was] of were) {
      if (was === undefined) held.delete(name);
      else held.set(name, was);
    }
  };
  /** One that is over where `depth` says so, and each around it that ends at the same place. */
  const endTaken = (over: (one: (typeof taken)[number]) => boolean): void => {
    for (let one = taken.at(-1); one !== undefined && over(one); one = taken.at(-1)) {
      putBack(one.were);
      taken.pop();
    }
  };
  /** The event before this one: a parameter stands behind a bracket or a comma, and nothing else. */
  let last = { text: '', end: 0 };
  for (const match of code.matchAll(EVENT)) {
    const at = match.index;
    const [text, dot, name] = match;
    let end = at + text.length;
    const beside = word.next === at;
    const first = /^[({,]$/.test(last.text) && code.slice(last.end, at).trim() === '';
    last = { text, end };
    if (text === '=>') {
      const open = taken.at(-1);
      if (open?.depth === frames.length) open.arrow = true;
      continue;
    }
    if (text === ';') {
      endTaken((one) => one.depth === frames.length);
      continue;
    }
    if (text === ',') {
      endTaken((one) => one.depth === frames.length && one.arrow === true);
      const open = frames.at(-1);
      if (open?.own === true && open.frame.expects !== undefined) open.frame.expects.past = true;
      if (open?.frame.browser === true) open.frame.live = frames.at(-2)?.frame.live ?? false;
      continue;
    }
    if (name === undefined && text.length === 1) {
      const top = frames.at(-1)?.frame;
      if ('([{'.includes(text)) {
        const called = text === '(' && beside ? word.name : '';
        if (held.get(called) === 'mover') return [];
        if (REAL_CLOCK.test(called)) {
          const scope = binding.using ? blocks.at(-1) : undefined;
          if (scope === undefined || !CALLEE.test(code.slice(binding.from, at))) return [];
          scope.live = true;
        }
        const frame = framed(text, called, top);
        if (text === '{' && frames.length <= (taken.at(-1)?.depth ?? -1)) {
          for (const [bound, was] of taken.pop()?.were ?? []) frame.outside.set(bound, was);
        }
        frames.push({ frame, own: called === 'expect', block: text === '{' });
        if (text === '{') blocks.push(frame);
        continue;
      }
      const closed = frames.pop();
      // The function was an expression, and what it stood in is over.
      endTaken((one) => frames.length < one.depth);
      if (closed?.block === true) putBack(blocks.pop()?.outside);
      else if (closed?.own === true) {
        const value = top?.expects?.held;
        if (value !== undefined && sticky(UPPER, code, end)) found.push({ ...value, use: 'limit' });
      }
      continue;
    }
    if (dot !== undefined) {
      read(`${beside ? word.name : ''}.${name}`, end);
      continue;
    }
    const declared = beside && DECLARES.test(word.name) ? word.name : undefined;
    read(text, end);
    if (name !== undefined && declared !== undefined) {
      const outside = blocks.at(-1)?.outside;
      if (outside?.has(name) === false) outside.set(name, held.get(name));
      held.delete(name);
    }
    if (name !== undefined && declared === undefined && first && held.has(name)) {
      // `({ started }: { started: number })` says it one bracket further in; an interface is no call.
      const inner = frames.at(-1)?.block === true ? 2 : 1;
      if (frames.at(-inner)?.block === false && sticky(PARAMETER, code, end)) {
        const depth = frames.length - inner;
        const open = taken.at(-1);
        const own =
          open?.depth === depth && open.arrow !== true ? open : { depth, were: new Map() };
        if (own !== open) taken.push(own);
        own.were.set(name, held.get(name));
        held.delete(name);
        continue;
      }
    }
    if (name !== undefined && sticky(BINDS, code, end)) {
      held.delete(name);
      binding = { name, from: BINDS.lastIndex, using: declared === 'using' };
      continue;
    }
    const kind = name === undefined ? 'instant' : held.get(name);
    if (kind === undefined || kind === 'mover') continue;
    if (kind === 'instant') {
      const start = sticky(MINUS, code, end)?.[1];
      if (start === undefined) {
        const fresh = name === undefined && binding.from === at && !sticky(OPERATOR, code, end);
        if (fresh) held.set(binding.name, 'instant');
        continue;
      }
      if (held.get(start) !== 'instant') continue;
      end = MINUS.lastIndex;
    }
    const frame = frames.at(-1)?.frame;
    if (frame?.live === true) continue;
    const value = { index: at, text: code.slice(at, end).replaceAll(/\s+/g, ' ') };
    const compared = sticky(COMPARED, code, end)?.[1];
    const bound = at - binding.from <= WRAPPED_MAX && WRAPPED.test(code.slice(binding.from, at));
    if (compared === '<' || (compared === '>' && frame?.call === 'if')) {
      found.push({ ...value, use: 'limit' });
    } else if (binding.from !== -1 && bound && compared === undefined) {
      held.set(binding.name, 'elapsed');
    } else if (frame?.message === true) found.push({ ...value, use: 'message' });
    else if (frame?.expects !== undefined && frame.expects.past !== true) {
      frame.expects.held ??= value;
    }
  }
  return found.sort((a, b) => a.index - b.index);
}
