// How a secret value may be WRITTEN, one list of spellings per character. `URL.href` escapes some
// characters and leaves others, each part of an address its own set, so no list of whole spellings
// is ever complete. Read a character at a time, with every spelling of it followed at once: no
// pattern goes back over a text, whatever a page holds.

import { escapeHtml } from '@ultimat3/core';

/** One spelling of one character. The letters of an escape are syntax: either case of them is it. */
interface Spelling {
  readonly text: string;
  readonly folds: boolean;
}

/** One value as a text may show it. */
export interface Written {
  /** Finds where its first characters may stand: the one thing a whole page is searched for. */
  readonly start: RegExp;
  readonly letters: readonly (readonly Spelling[])[];
  /** The longest it can be written. */
  readonly longest: number;
  /** Characters of base64 beside it that carry some of its bits. */
  readonly before: number;
  readonly after: number;
}

export interface Stretch {
  readonly from: number;
  readonly to: number;
}

/** How many characters `start` looks for: past the origin that every link of a page begins with. */
const START_LETTERS = 40;
/**
 * The characters that also begin an escape of their own, so that a pattern has a choice to go back
 * on. `start` stops at the second: a choice made twice is a cost with a bound, whatever the text.
 */
const OPENS_AN_ESCAPE = /^[\\&%]$/;
/** Only HTML writes these otherwise, by number. Their case is the value's: `Hunter2` is not `hunter2`. */
const PLAIN = /^[A-Za-z0-9]$/;
const PUNCTUATION = /^[!-/:-@[-`{-~]$/;
/** What a URL drops out of the text it is given. */
const DROPPED = /^[\t\n\r]$/;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\/]/g;

const utf8 = new TextEncoder();
const hex = (code: number, width: number): string => code.toString(16).padStart(width, '0');
const percent = (text: string): string =>
  [...text]
    .map((char) =>
      PLAIN.test(char)
        ? char
        : Array.from(utf8.encode(char), (byte) => `%${hex(byte, 2)}`).join(''),
    )
    .join('');
const json = (text: string): string => JSON.stringify(text).slice(1, -1);

/** What only one writer does with one character. */
const ALSO: ReadonlyMap<string, readonly string[]> = new Map([
  [' ', ['+']],
  ["'", ['&apos;']],
  ['\u00a0', ['&nbsp;']],
  // The path of an address: `new URL()` turns it round.
  ['\\', ['/']],
]);

/** By number, as HTML may write any character. */
const references = (char: string): readonly string[] => {
  const code = char.codePointAt(0) ?? 0;
  return [`&#${String(code)};`, `&#0${String(code)};`, `&#x${hex(code, 0)};`];
};

/** The ways one character is escaped once: in an address, in JSON or a script, in HTML. */
const escapesOf = (char: string): readonly string[] => {
  return [
    percent(char),
    json(char),
    char
      .split('')
      .map((unit) => `\\u${hex(unit.charCodeAt(0), 4)}`)
      .join(''),
    escapeHtml(char),
    ...references(char),
    ...(PUNCTUATION.test(char) ? [`\\${char}`] : []),
    ...(ALSO.get(char) ?? []),
  ];
};

/**
 * Escaped once, or twice: an address in the query of another one, JSON in an attribute or in a line
 * of JSON. `drops`: a line break may be missing altogether.
 */
function spellingsOf(char: string, drops: boolean): readonly Spelling[] {
  const raw = { text: char, folds: false };
  if (PLAIN.test(char)) return [raw, ...references(char).map((text) => ({ text, folds: true }))];
  const once = escapesOf(char);
  const twice = once.flatMap((escaped) => [percent(escaped), json(escaped), escapeHtml(escaped)]);
  const texts = new Set([...once, ...twice].map((text) => text.toLowerCase()));
  // A letter with an accent is one of its own "escapes" where the writer leaves it alone.
  for (const own of [char, char.toLowerCase()]) texts.delete(own);
  if (drops && DROPPED.test(char)) texts.add('');
  return [raw, ...Array.from(texts, (text) => ({ text, folds: true }))];
}

const sourceOf = ({ text, folds }: Spelling): string => {
  const literal = text.replace(REGEX_SPECIAL, '\\$&');
  return folds
    ? literal.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`)
    : literal;
};

const written = (value: string, drops: boolean, before = 0, after = 0): Written => {
  const chars = [...value];
  const letters = chars.map((char) => spellingsOf(char, drops));
  const choices = chars.flatMap((char, at) => (OPENS_AN_ESCAPE.test(char) ? [at] : []));
  const start = letters
    .slice(0, Math.min(START_LETTERS, (choices[1] ?? START_LETTERS) + 1))
    .map((spellings) => `(?:${spellings.map(sourceOf).join('|')})`)
    .join('');
  const longest = letters.reduce(
    (total, spellings) => total + Math.max(...spellings.map(({ text }) => text.length)),
    0,
  );
  return { start: new RegExp(start, 'g'), letters, longest, before, after };
};

/**
 * The value inside base64, as `Basic` credentials and a token's claims carry it. What stands before
 * it shifts it by none, one or two bytes, so there are three texts; the characters it shares with
 * its neighbours are not in them, and are the `before` and `after` of each.
 */
function inBase64(value: string, floor: number): readonly Written[] {
  const bytes = utf8.encode(value);
  return [0, 1, 2].flatMap((lead) => {
    const shifted = new Uint8Array(lead + bytes.length);
    shifted.set(bytes, lead);
    const whole = Math.floor((shifted.length * 8) / 6);
    const text = btoa(Array.from(shifted, (byte) => String.fromCharCode(byte)).join('')).slice(
      lead === 0 ? 0 : lead + 1,
      whole,
    );
    if (text.length < floor) return [];
    const forAddresses = text.replaceAll('+', '-').replaceAll('/', '_');
    return [...new Set([text, forAddresses])].map((each) =>
      written(each, false, lead === 0 ? 0 : 1, shifted.length % 3 === 0 ? 0 : 1),
    );
  });
}

/**
 * Every way `value` may stand in a text. `floor`: a form shorter than this is not looked for. The
 * space around the value is not part of it: an address drops it, and it tells a reader nothing.
 */
export function writtenForms(value: string, floor: number): readonly Written[] {
  const trimmed = value.trim();
  const bare = trimmed.length >= floor ? trimmed : value;
  const drops = bare.replace(/[\t\n\r]/g, '').length >= floor;
  return [written(bare, drops), ...inBase64(bare, floor)];
}

/**
 * Where a value ends that begins at `from`, or nothing when none does. Every place a spelling so
 * far can have ended is kept, each once. `cut`: the text was held to a cap, so one it stops in the
 * middle of ends there.
 */
function endFrom(
  text: string,
  from: number,
  letters: Written['letters'],
  cut: boolean,
): number | undefined {
  let ends = [from];
  for (const spellings of letters) {
    const next: number[] = [];
    for (const at of ends) {
      if (cut && at === text.length) return at;
      for (const { text: said, folds } of spellings) {
        if (said !== '' && text.charCodeAt(at) !== said.charCodeAt(0)) continue;
        const end = at + said.length;
        if (next.includes(end)) continue;
        const there = text.slice(at, end);
        const same = folds ? there.toLowerCase() : there;
        if (cut && end > text.length && said.startsWith(same)) return text.length;
        if (same === said) next.push(end);
      }
    }
    if (next.length === 0) return undefined;
    ends = next;
  }
  return Math.max(...ends);
}

/** Every stretch of `text` that one of `forms` covers, in no order, overlaps and all. */
export function stretchesOf(
  text: string,
  forms: readonly Written[],
  cut: boolean,
): readonly Stretch[] {
  const found: Stretch[] = [];
  for (const { start, letters, longest, before, after } of forms) {
    const add = (from: number, to: number): void => {
      found.push({ from: Math.max(0, from - before), to: Math.min(text.length, to + after) });
    };
    start.lastIndex = 0;
    for (let hit = start.exec(text); hit !== null; hit = start.exec(text)) {
      const end = endFrom(text, hit.index, letters, false);
      if (end !== undefined) add(hit.index, end);
      // One may begin inside the last, so the next is looked for a character on.
      start.lastIndex = hit.index + 1;
    }
    if (!cut) continue;
    for (let from = Math.max(0, text.length - longest); from < text.length; from += 1) {
      if (endFrom(text, from, letters, true) !== text.length) continue;
      add(from, text.length);
      break;
    }
  }
  return found;
}
