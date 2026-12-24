// The inputs a reader is timed on: `start + pump × n + end`, with the pumps read off that reader's
// own regexes and string literals, plus the characters a hand-written list leaves out — every line
// terminator, the wide spaces, NUL and half a surrogate pair. A fuzz without U+2028 passed a
// Markdown parser that took seconds: `.` stops there, so the match only fails if it is present.

import type { Shape } from './input-growth-measure';
import { attacksOf, regexSites } from './input-growth-regex';

/** Tried on every reader, whatever its source spells. */
export const EVERY_PUMP = [
  ' ',
  '\t',
  '\n',
  '\r\n',
  '\u2028',
  '\u2029',
  '\u0085',
  '\u00a0',
  '\u3000',
  '\ufeff',
  '\0',
  '\ud800',
  '\udc00',
  'a',
  '0',
  '\u{1f600}',
] as const;

/** Tried after a `start`, where every pump is tried once per start. */
const AFTER_START = [' ', '\n', '\u2028', 'a', '0'] as const;

/**
 * What stops a match just short, because `.` refuses it too. A plain `x` as well where a repeat
 * could run on to the end of the text without one: over spaces, and in a regex's own attacks.
 */
const HARD_END = '\u2028x';
const ENDS = ['x', HARD_END] as const;
/** A regex's attacks are tried behind every start too, while a reader has fewer shapes than this. */
const ENOUGH_SHAPES = 480;
const MAX_WORDS = 40;
const MAX_WORD_LENGTH = 12;
const MAX_PUNCTUATION = 32;

/** What one part of a list is told from the next by: names that differ, and cells, go between. */
const SEPARATORS = [',', ';', '&', '|', '=', ':', '/', '.', '\t', ' '];

/** Pairs that nest: `open × n + close × n` is the shape one repeated pump cannot make. */
const PAIRS = [
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['<', '>'],
  ['<a>', '</a>'],
  ['"', '"'],
  ['*', '*'],
] as const;

export interface Alphabet {
  /** Texts the readers' source spells: a delimiter, a keyword, an escape. */
  readonly words: readonly string[];
  readonly attacks: readonly { readonly prefix: string; readonly pump: string }[];
}

const STRING_LITERAL = /'((?:[^'\\\n]|\\.)*)'/g;
const NOT_CODE = /^\s*(?:import|export)\b[^\n]*\bfrom\b[^\n]*$/gm;
const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['0', '\0'],
]);

const unescaped = (literal: string): string =>
  literal.replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(.))/g, (_, wide, narrow, char) =>
    char === undefined
      ? String.fromCharCode(Number.parseInt(wide ?? narrow, 16))
      : (ESCAPES.get(char) ?? char),
  );

/** What the source of one reader — comments blanked — says it looks for. */
export function alphabetOf(sources: readonly string[]): Alphabet {
  const words = new Set<string>();
  const attacks = new Map<string, Alphabet['attacks'][number]>();
  for (const source of sources) {
    const code = source.replace(NOT_CODE, '');
    const sites = regexSites(code);
    for (const site of sites) {
      for (const attack of attacksOf(site.source)) attacks.set(JSON.stringify(attack), attack);
      // A class's members are delimiters as much as a literal's are.
      for (const char of site.source.replace(/\\[a-zA-Z]/g, '')) {
        if (/[^\w\s\\]/.test(char)) words.add(char);
      }
    }
    for (const [, literal = ''] of code.matchAll(STRING_LITERAL)) {
      const word = unescaped(literal);
      // A sentence is a message, and a bare name is a property: neither is something it scans for.
      if (word === '' || word.length > MAX_WORD_LENGTH || /^[\w$]{3,}$|\w \w/.test(word)) continue;
      words.add(word);
    }
  }
  const all = [...words].sort((a, b) => a.length - b.length);
  return { words: all.slice(0, MAX_WORDS), attacks: [...attacks.values()] };
}

const quoted = (text: string): string =>
  JSON.stringify(text).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

const fill = (pump: string, n: number): string =>
  pump.repeat(Math.max(1, Math.ceil(n / pump.length)));

const run = (start: string, pump: string, end: string): Shape => ({
  label: [
    start === '' ? '' : `${quoted(start)} + `,
    `${quoted(pump)} × n`,
    end && ` + ${quoted(end)}`,
  ].join(''),
  build: (n) => `${start}${fill(pump, n - start.length)}${end}`,
});

const nested = (start: string, open: string, close: string): Shape => ({
  label: `${start === '' ? '' : `${quoted(start)} + `}${quoted(open)} × n + ${quoted(close)} × n`,
  build: (n) => `${start}${fill(open, n / 2)}${fill(close, n / 2)}`,
});

/** `* ** *** …`: runs of every length, so nothing that remembers one length remembers them all. */
const staircase = (step: string): Shape => ({
  label: `${quoted(step)} × 1, 2, 3 … up to √n, spaced`,
  build: (n) => {
    const parts: string[] = [];
    for (let size = 0, run = 1; size < n; size += run * step.length + 1, run += 1) {
      parts.push(step.repeat(run), 'a');
    }
    return parts.join('');
  },
});

/** A name that never repeats, for whatever is looked up by one. */
const numbered = (before: string, after: string): Shape => ({
  label: `${quoted(before)} 1, 2, 3 … ${quoted(after)}`,
  build: (n) => {
    const parts: string[] = [];
    for (let size = 0, at = 0; size < n; at += 1) {
      const part = `${before}${at.toString(36)}${after}`;
      parts.push(part);
      size += part.length;
    }
    return parts.join('');
  },
});

/** One line `√n` cells wide over `n` one-cell lines: a reader that pads each row writes `n^1.5`. */
const wideTable = (cell: string, rule: string): Shape => ({
  label: `${quoted(cell)} × √n, ${quoted(rule)} × √n, then ${quoted(`${cell[0] ?? ''}\n`)} × n`,
  build: (n) => {
    const wide = Math.max(1, Math.floor(Math.sqrt(n)));
    return `${cell.repeat(wide)}\n${rule.repeat(wide)}\n${fill(`${cell[0] ?? ''}\n`, n - 2 * wide)}`;
  },
});

export interface ShapeOptions {
  /** Texts that put a reader where its slow part is: an opened tag, a list item. */
  readonly starts?: readonly string[] | undefined;
  /** Pumps worth trying that no literal in the source spells. */
  readonly pumps?: readonly string[] | undefined;
}

/** Every shape for one reader, each once, in a fixed order. */
export function shapesFor(alphabet: Alphabet, options: ShapeOptions = {}): readonly Shape[] {
  const starts = options.starts ?? [];
  const marks = alphabet.words.filter((word) => /[^\w\s]/.test(word)).slice(0, MAX_PUNCTUATION);
  const singles = marks.filter((mark) => mark.length === 1);
  const spelled = [...alphabet.words, ...(options.pumps ?? [])];
  const near = marks.flatMap((mark) => [`${mark} `, `${mark}a`]);
  const shapes: Shape[] = [];
  for (const pump of EVERY_PUMP) for (const end of ENDS) shapes.push(run('', pump, end));
  for (const pump of [...spelled, ...near]) shapes.push(run('', pump, HARD_END));
  for (const mark of singles) {
    // A delimiter after the run hands the run on as one part: `<spaces>x=` is a cookie's name.
    for (const pump of [' ', 'a']) shapes.push(run('', pump, ` x${mark}x`));
    shapes.push(staircase(mark));
    if (SEPARATORS.includes(mark)) {
      shapes.push(numbered('k', mark), wideTable(`${mark}a`, `${mark}-`));
    }
  }
  shapes.push(numbered('\n', ''), numbered(' a', '="b"'));
  for (const start of starts) {
    for (const pump of AFTER_START) for (const end of ENDS) shapes.push(run(start, pump, end));
    for (const pump of spelled) shapes.push(run(start, pump, HARD_END));
  }
  for (const [open, close] of PAIRS) {
    for (const start of ['', ...starts]) shapes.push(nested(start, open, close));
  }
  for (const { prefix, pump } of alphabet.attacks) {
    for (const end of ENDS) shapes.push(run(prefix, pump, end));
  }
  const crossed = starts.flatMap((start) =>
    alphabet.attacks.map(({ prefix, pump }) => run(`${start}${prefix}`, pump, HARD_END)),
  );
  const unique = new Map(shapes.map((shape) => [shape.label, shape]));
  for (const shape of crossed) {
    if (unique.size >= ENOUGH_SHAPES) break;
    unique.set(shape.label, shape);
  }
  return [...unique.values()];
}
