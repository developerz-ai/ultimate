// Where a parameter or a local of a handle's name shadows it: the ranges of masked source in which
// `db` is some other binding — `(db: Repo) => …`, `function f({ db }) {…}`, `const db = …` in a
// block. Read without a parser, so it errs wide: a range it cannot bound runs to the enclosing block,
// and a call inside one is reported by `filtered-write-chain`, never rewritten.

type Range = readonly [number, number];

const OPENERS = '({[';
const CLOSERS = ')}]';
/** `if (db) {` is a condition, not a parameter list. */
const CONDITION = /\b(?:if|while|for|switch|with)\s*$/;
/** What follows a parameter list: an arrow, a body, or a return type before either. */
const AFTER_PARAMS = /^\s*(?:=>|\{|:)/;
const DECLARED = /\b(?:const|let|var)\s*$/;

/** Bracket structure: each opener's matching closer, and each offset's innermost open bracket. */
function brackets(masked: string): { close: Int32Array; inner: Int32Array } {
  const close = new Int32Array(masked.length).fill(-1);
  const inner = new Int32Array(masked.length).fill(-1);
  const stack: number[] = [];
  for (let index = 0; index < masked.length; index += 1) {
    inner[index] = stack.at(-1) ?? -1;
    const char = masked[index] as string;
    if (OPENERS.includes(char)) stack.push(index);
    else if (CLOSERS.includes(char)) {
      const open = stack.pop();
      if (open !== undefined) close[open] = index;
    }
  }
  return { close, inner };
}

/** The ranges where `name` is a binding other than the handle declarations at `handles`. */
export function shadowRanges(
  masked: string,
  name: string,
  handles: ReadonlySet<number>,
): readonly Range[] {
  const { close, inner } = brackets(masked);
  /** The nearest `{…}` around `at`, or the whole file. */
  const block = (at: number): Range => {
    let open = inner[at] ?? -1;
    while (open !== -1 && masked[open] !== '{') open = inner[open] ?? -1;
    return open === -1 ? [0, masked.length] : [open, close[open] ?? masked.length];
  };
  /** A function's scope from `start`: its `{…}` body, an expression body to its end, else wide. */
  const body = (start: number, from: number): Range => {
    const arrow = /^\s*=>\s*/.exec(masked.slice(from));
    const at =
      arrow === null
        ? from + (/^\s*/.exec(masked.slice(from))?.[0].length ?? 0)
        : from + arrow[0].length;
    if (masked[at] === '{') return [start, close[at] ?? masked.length];
    if (arrow === null) return [start, block(start)[1]];
    for (let index = at; index < masked.length; index += 1) {
      const char = masked[index] as string;
      if (OPENERS.includes(char)) index = Math.max(index, close[index] ?? masked.length);
      else if (CLOSERS.includes(char) || char === ',' || char === ';') return [start, index];
    }
    return [start, masked.length];
  };
  /** The parameter list `(` at `open` binds over its function's body; `undefined` if not one. */
  const params = (open: number): Range | undefined => {
    const end = close[open] ?? -1;
    if (end === -1 || CONDITION.test(masked.slice(0, open))) return undefined;
    const after = masked.slice(end + 1);
    if (!AFTER_PARAMS.test(after)) return undefined;
    return /^\s*:/.test(after) ? [open, block(open)[1]] : body(open, end + 1);
  };
  const ranges: Range[] = [];
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const match of masked.matchAll(new RegExp(`(?<![\\w$.])${escaped}(?![\\w$])`, 'g'))) {
    const at = match.index;
    // A read of the name — `db.posts`, `db(…)`, `db[k]` — binds nothing.
    if (handles.has(at) || /^\s*(?:\.(?!\.\.)|\(|\[)/.test(masked.slice(at + name.length)))
      continue;
    const before = masked.slice(0, at);
    const after = masked.slice(at + name.length);
    if (DECLARED.test(before)) {
      const scope = block(at);
      if (scope[0] !== 0 || scope[1] !== masked.length) ranges.push(scope);
      continue;
    }
    if (/^\s*=>/.test(after)) {
      ranges.push(body(at, at + name.length));
      continue;
    }
    let open = inner[at] ?? -1;
    // One level of destructuring: `{ db }` inside a parameter list or a declaration.
    if (open !== -1 && masked[open] !== '(') {
      if (DECLARED.test(masked.slice(0, open))) {
        ranges.push(block(open));
        continue;
      }
      open = inner[open] ?? -1;
    }
    const scope = open !== -1 && masked[open] === '(' ? params(open) : undefined;
    if (scope !== undefined) ranges.push(scope);
  }
  return ranges;
}
