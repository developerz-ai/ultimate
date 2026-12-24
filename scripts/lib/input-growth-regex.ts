// Attack strings read off a regex: for each unbounded quantifier, the shortest text that reaches it
// (`prefix`) and what it repeats (`pump`). A backtracking match is slow on exactly those shapes, so
// they are derived from the pattern and never from what its author thought to try.

export interface Attack {
  readonly prefix: string;
  readonly pump: string;
}

type Node =
  | { readonly kind: 'chars'; readonly samples: readonly string[] }
  | { readonly kind: 'seq'; readonly items: readonly Node[] }
  | { readonly kind: 'alt'; readonly options: readonly Node[] }
  | { readonly kind: 'repeat'; readonly node: Node; readonly min: number; readonly many: boolean };

/** A `{n,m}` reaching this far is a loop as far as time goes. */
const MANY = 1000;
/** A `{n,}` sample repeats this often at most: the prefix has to reach the loop, not be one. */
const MIN_REPEATS = 16;
const MAX_CLASS_SAMPLES = 8;

const NOTHING: Node = { kind: 'seq', items: [] };
const chars = (...samples: string[]): Node => ({ kind: 'chars', samples });

/** One character per member kind a class escape holds; `\u2028` is the one `.` and `\s` differ on. */
const ESCAPED: ReadonlyMap<string, readonly string[]> = new Map([
  ['s', [' ', '\n', '\u2028']],
  ['S', ['a']],
  ['d', ['0']],
  ['D', ['a', ' ']],
  ['w', ['a', '0', '_']],
  ['W', [' ', '-']],
  ['n', ['\n']],
  ['r', ['\r']],
  ['t', ['\t']],
  ['v', ['\v']],
  ['f', ['\f']],
  ['0', ['\0']],
]);
/** What a negated class or a `.` is tried with, beside every literal the same pattern spells. */
const ANY = ['a', ' ', '0', '-', '\u2028'];

interface Cursor {
  readonly source: string;
  at: number;
  /** Every character the pattern spells: what a negated class most often shares with its follow. */
  readonly literals: ReadonlySet<string>;
}

/** The character or class one escape stands for; `null` for a zero-width or back reference. */
function readEscape(cursor: Cursor): readonly string[] | null {
  const { source } = cursor;
  const letter = source[cursor.at + 1] ?? '';
  cursor.at += 2;
  const hex = /^(?:x([0-9a-f]{2})|u([0-9a-f]{4})|u\{([0-9a-f]+)\})/i.exec(
    source.slice(cursor.at - 1, cursor.at + 9),
  );
  const point = Number.parseInt(hex?.[1] ?? hex?.[2] ?? hex?.[3] ?? '', 16);
  // Past the last code point it is no escape: legal without `u`, where `\u` is the letter.
  if (hex !== null && point <= 0x10ffff) {
    cursor.at += hex[0].length - 1;
    return [String.fromCodePoint(point)];
  }
  if (
    (letter === 'p' || letter === 'P' || letter === 'k') &&
    /[{<]/.test(source[cursor.at] ?? '')
  ) {
    const close = source.indexOf(letter === 'k' ? '>' : '}', cursor.at);
    // Never closed, it is the letter alone (legal without `u`); a cursor set from -1 goes backwards.
    if (close === -1) return [letter];
    const name = source.slice(cursor.at + 1, close);
    cursor.at = close + 1;
    if (letter === 'k') return null;
    return /^(?:Cc|Cf|C)$/.test(name) === (letter === 'p') ? ['\u0001'] : ['a', '0', 'é'];
  }
  if (letter === 'c') cursor.at += 1;
  if (letter === 'b' || letter === 'B' || /[1-9]/.test(letter)) return null;
  return ESCAPED.get(letter) ?? [letter];
}

function readClass(cursor: Cursor): Node {
  const { source } = cursor;
  const from = cursor.at;
  cursor.at += 1;
  const negated = source[cursor.at] === '^';
  if (negated) cursor.at += 1;
  const members: string[] = [];
  while (cursor.at < source.length && source[cursor.at] !== ']') {
    if (source[cursor.at] === '\\') {
      const escaped = source[cursor.at + 1] === 'b' ? ['\b'] : null;
      if (escaped !== null) cursor.at += 2;
      members.push(...(escaped ?? readEscape(cursor) ?? []));
      continue;
    }
    // A range's own `-` is skipped: both ends are members, and one inside it adds no new shape.
    if (source[cursor.at] !== '-' || source[cursor.at + 1] === ']') {
      members.push(String.fromCodePoint(source.codePointAt(cursor.at) ?? 0));
    }
    cursor.at += 1;
  }
  cursor.at += 1;
  if (!negated) return chars(...new Set(members));
  let admits: RegExp;
  try {
    admits = new RegExp(source.slice(from, cursor.at), 'u');
  } catch {
    return chars('a');
  }
  return chars(...[...ANY, ...cursor.literals].filter((char) => admits.test(char)));
}

function readQuantifier(cursor: Cursor, node: Node): Node {
  const { source } = cursor;
  const braces = /^\{(\d+)(,?)(\d*)\}/.exec(source.slice(cursor.at, cursor.at + 16));
  const sign = source[cursor.at] ?? '';
  let min = 0;
  let max = 1;
  if (sign === '*' || sign === '+') {
    min = sign === '+' ? 1 : 0;
    max = Number.POSITIVE_INFINITY;
    cursor.at += 1;
  } else if (sign === '?') {
    cursor.at += 1;
  } else if (braces !== null) {
    min = Number(braces[1]);
    max = braces[2] === '' ? min : braces[3] === '' ? Number.POSITIVE_INFINITY : Number(braces[3]);
    cursor.at += braces[0].length;
  } else {
    return node;
  }
  if (source[cursor.at] === '?') cursor.at += 1;
  return { kind: 'repeat', node, min, many: max >= MANY };
}

function readAtom(cursor: Cursor): Node {
  const { source } = cursor;
  const char = source[cursor.at] ?? '';
  if (char === '[') return readClass(cursor);
  if (char === '\\') {
    const samples = readEscape(cursor);
    return samples === null ? NOTHING : chars(...samples);
  }
  if (char === '(') {
    const open = /^\((?:\?(?:[:=!]|<[=!]|<[A-Za-z_$][\w$]*>))?/.exec(source.slice(cursor.at));
    cursor.at += open?.[0].length ?? 1;
    const inner = readAlternatives(cursor);
    cursor.at += 1;
    // Text a negative look refuses is not on the way to what follows it, but it is read all the same.
    return /[!]$/.test(open?.[0] ?? '')
      ? { kind: 'repeat', node: inner, min: 0, many: false }
      : inner;
  }
  const point = String.fromCodePoint(source.codePointAt(cursor.at) ?? 0);
  cursor.at += point.length;
  if (char === '^' || char === '$') return NOTHING;
  if (char === '.') {
    const line = /[\n\r\u2028\u2029]/;
    return chars(...[...ANY, ...cursor.literals].filter((sample) => !line.test(sample)));
  }
  return chars(point);
}

function readAlternatives(cursor: Cursor): Node {
  const options: Node[] = [];
  let items: Node[] = [];
  while (cursor.at < cursor.source.length && cursor.source[cursor.at] !== ')') {
    if (cursor.source[cursor.at] === '|') {
      cursor.at += 1;
      options.push({ kind: 'seq', items });
      items = [];
      continue;
    }
    items.push(readQuantifier(cursor, readAtom(cursor)));
  }
  options.push({ kind: 'seq', items });
  return options.length === 1 ? (options[0] ?? NOTHING) : { kind: 'alt', options };
}

/** Short text `node` matches: each character's first sample, and the first option that is not empty. */
function sampleOf(node: Node): string {
  switch (node.kind) {
    case 'chars':
      return node.samples[0] ?? '';
    case 'seq':
      return node.items.map(sampleOf).join('');
    case 'alt':
      return node.options.map(sampleOf).find((sample) => sample !== '') ?? '';
    case 'repeat':
      return sampleOf(node.node).repeat(Math.min(node.min, MIN_REPEATS));
  }
}

/** Every single text one turn of a loop over `node` can take. */
function turnsOf(node: Node): readonly string[] {
  if (node.kind === 'chars') return node.samples.slice(0, MAX_CLASS_SAMPLES);
  if (node.kind === 'alt') return node.options.flatMap(turnsOf);
  return [sampleOf(node)];
}

function walk(node: Node, prefix: string, found: Attack[]): void {
  if (node.kind === 'seq') {
    let reached = prefix;
    for (const item of node.items) {
      walk(item, reached, found);
      reached += sampleOf(item);
    }
  } else if (node.kind === 'alt') {
    for (const option of node.options) walk(option, prefix, found);
  } else if (node.kind === 'repeat') {
    if (node.many) {
      for (const pump of turnsOf(node.node)) {
        if (pump === '') continue;
        found.push({ prefix, pump });
        // An unanchored search starts over at every occurrence of what opens the match.
        if (prefix !== '') found.push({ prefix: '', pump: `${prefix}${pump}` });
      }
      if (prefix !== '') found.push({ prefix: '', pump: prefix });
    }
    walk(node.node, prefix, found);
  }
}

/** The attack strings of one pattern, each once. A pattern that does not parse here has none. */
export function attacksOf(source: string): readonly Attack[] {
  const literals = new Set(source.replace(/\\[a-zA-Z]|[()[\]|^$?*+{}\\]/g, '').slice(0, 64));
  const cursor: Cursor = { source, at: 0, literals };
  const found: Attack[] = [];
  walk(readAlternatives(cursor), '', found);
  return [...new Map(found.map((attack) => [JSON.stringify(attack), attack])).values()];
}

export interface RegexSite {
  readonly source: string;
  readonly flags: string;
  /** 0-based offset in the text it was read from. */
  readonly index: number;
}

const REGEX_LITERAL = /\/(?![/*])((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([dgimsuvy]*)/g;
/** After a value a `/` divides; after one of these words it opens a pattern all the same. */
const VALUE_BEFORE = /[\w$)\]]\s*$/;
const WORD_BEFORE =
  /\b(?:await|case|delete|do|else|in|instanceof|new|of|return|typeof|void|yield)\s*$/;

/** Every regex literal in TypeScript whose comments are already blanked. */
export function regexSites(code: string): readonly RegexSite[] {
  const sites: RegexSite[] = [];
  REGEX_LITERAL.lastIndex = 0;
  for (let match = REGEX_LITERAL.exec(code); match !== null; match = REGEX_LITERAL.exec(code)) {
    const [, source = '', flags = ''] = match;
    const before = code.slice(Math.max(0, match.index - 40), match.index);
    const divides = VALUE_BEFORE.test(before) && !WORD_BEFORE.test(before);
    if (divides || !compiles(source, flags)) {
      REGEX_LITERAL.lastIndex = match.index + 1; // The next `/` may open one.
      continue;
    }
    sites.push({ source, flags, index: match.index });
  }
  return sites;
}

function compiles(source: string, flags: string): boolean {
  try {
    new RegExp(source, flags);
    return true;
  } catch {
    return false;
  }
}
