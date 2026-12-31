// How a secret value may be WRITTEN. One rule and no list of whole spellings: the text and the value
// are both read as an address, HTML and JSON would read them, a character at a time and up to
// `MOST_READINGS` times, and compared after each. Which of its characters a writer escaped, and how it
// padded a number, is then no question. Base64 is the one other way a value is looked for.

/** One text to look for, and the characters beside it that carry some of its bits. */
export interface Needle {
  readonly text: string;
  readonly before: number;
  readonly after: number;
}

export interface Stretch {
  readonly from: number;
  readonly to: number;
}

/** Escaped twice, by an address in an address or JSON in HTML, and one escape of the value's own. */
const MOST_READINGS = 3;
/** A `%` escape is one character's and no byte more: a stray one behind it hid the whole. */
const ESCAPE =
  /%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-7](?:%[89ab][\da-f]){3}|%[0-7][\da-f]|\+|&(?:#\d+|#x[\da-f]+|amp|lt|gt|quot|apos|nbsp);|\\(?:u[\da-f]{4}|["\\/bfnrt])/gi;
/** What is left of an escape that the text was cut in, a character of several bytes included. */
const CUT_ESCAPE = /(?:(?:%[\da-f]{0,2}){1,4}|&[#\w]*|\\{1,3}(?:u[\da-f]{0,3})?)$/i;
const NAMED: ReadonlyMap<string, string> = new Map([
  ['+', ' '],
  ['&amp;', '&'],
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&apos;', "'"],
  ['&nbsp;', '\u00a0'],
  ['\\b', '\b'],
  ['\\f', '\f'],
  ['\\n', '\n'],
  ['\\r', '\r'],
  ['\\t', '\t'],
]);

/** The character an escape stands for, or the escape itself when it stands for none. */
function meaningOf(said: string): string {
  const named = NAMED.get(said.toLowerCase());
  if (named !== undefined) return named;
  if (said.startsWith('%')) {
    try {
      return decodeURIComponent(said);
    } catch {
      return said;
    }
  }
  if (said.startsWith('&')) {
    const code = Number(`0${said.slice(2, -1)}`);
    return code <= 0x10_ffff ? String.fromCodePoint(code) : said;
  }
  return said.length === 6
    ? String.fromCharCode(Number.parseInt(said.slice(2), 16))
    : said.slice(1);
}

interface Reading {
  readonly text: string;
  /** Where a place in `text` is in the text that was read first. */
  readonly was: (at: number) => number;
}

/** `text` with each of its escapes read once, or nothing when it has none. */
function readOnce({ text, was }: Reading): Reading | undefined {
  /** Each escape: where its character is now, how long that is, and where the escape was. */
  const read: { readonly at: number; readonly end: number; from: number; to: number }[] = [];
  let shorter = 0;
  const next = text.replace(ESCAPE, (said: string, from: number) => {
    const meaning = meaningOf(said);
    const at = from - shorter;
    const to = from + said.length;
    read.push({ at, end: at + meaning.length, from, to });
    shorter += said.length - meaning.length;
    return meaning;
  });
  if (next === text) return undefined;
  return {
    text: next,
    was(at): number {
      let [low, high] = [0, read.length];
      while (low < high) {
        const middle = (low + high) >>> 1;
        if ((read[middle]?.at ?? 0) <= at) low = middle + 1;
        else high = middle;
      }
      const last = read[low - 1];
      if (last === undefined) return was(at);
      return was(at < last.end ? last.from : last.to + at - last.end);
    },
  };
}

function readFrom(text: string): readonly Reading[] {
  const all: Reading[] = [];
  let next: Reading | undefined = { text, was: (at) => at };
  while (next !== undefined && all.length <= MOST_READINGS) {
    all.push(next);
    next = readOnce(next);
  }
  return all;
}

/**
 * The digits of a `%2f` are the same in either case, in a value that holds one as well. And as it
 * stands: `100%cafe-1` is no escape but a sign before the value `cafe-1`, whose letters keep theirs.
 */
function readings(text: string): readonly Reading[] {
  const folded = text.replace(/%[\da-f]{2}/gi, (said) => said.toUpperCase());
  return folded === text ? readFrom(text) : [...readFrom(text), ...readFrom(folded)];
}

/**
 * The value inside base64, as `Basic` credentials and a token's claims carry it. What stands before
 * it shifts it by none, one or two bytes, so there are three texts; the characters it shares with
 * its neighbours are not in them, and are the `before` and `after` of each.
 */
function inBase64(value: string): readonly Needle[] {
  const bytes = new TextEncoder().encode(value);
  return [0, 1, 2].flatMap((lead) => {
    const shifted = new Uint8Array(lead + bytes.length);
    shifted.set(bytes, lead);
    const whole = Math.floor((shifted.length * 8) / 6);
    const text = shifted.toBase64().slice(lead === 0 ? 0 : lead + 1, whole);
    const around = { before: lead === 0 ? 0 : 1, after: shifted.length % 3 === 0 ? 0 : 1 };
    const forAddresses = text.replaceAll('+', '-').replaceAll('/', '_');
    return [
      { text, ...around },
      { text: forAddresses, ...around },
    ];
  });
}

/**
 * What to look for in a text that may show `value`, none of it shorter than `floor`. The space
 * around the value is not part of it: an address drops it, and it tells a reader nothing.
 */
export function needlesOf(value: string, floor: number): readonly Needle[] {
  const trimmed = value.trim();
  const bare = trimmed.length >= floor ? trimmed : value;
  const needles = [{ text: bare, before: 0, after: 0 }, ...inBase64(bare)].flatMap((needle) =>
    readings(needle.text).map(({ text }) => ({ ...needle, text })),
  );
  const byText = new Map(needles.map((needle) => [needle.text, needle]));
  return [...byText.values()].filter(({ text }) => text.length >= floor);
}

/** As it ends, and without the escape it may have been cut in, or the two: `\\&quo`. */
const endsOf = (text: string): readonly string[] => {
  const whole = text.replace(CUT_ESCAPE, '');
  return [text, whole, whole.replace(CUT_ESCAPE, '')];
};

/** How many of the first characters of `needle` the text ends with. */
function begunAtEnd(text: string, needle: string): number {
  let length = Math.min(text.length, needle.length - 1);
  while (length > 0 && !text.endsWith(needle.slice(0, length))) length -= 1;
  return length;
}

/**
 * Every stretch of `text` that one of `needles` covers, in no order, overlaps and all. `cut`: the
 * text was held to a cap, so one that only begins at its end counts.
 */
export function stretchesOf(
  text: string,
  needles: readonly Needle[],
  cut: boolean,
): readonly Stretch[] {
  const found: Stretch[] = [];
  for (const { text: read, was } of readings(text)) {
    const ends = cut ? endsOf(read) : [];
    for (const { text: needle, before, after } of needles) {
      const add = (from: number, to: number): void => {
        const end = Math.min(read.length, to + after);
        found.push({ from: was(Math.max(0, from - before)), to: was(end) });
      };
      for (let at = read.indexOf(needle); at !== -1; at = read.indexOf(needle, at + 1)) {
        add(at, at + needle.length);
      }
      for (const end of ends) {
        const begun = begunAtEnd(end, needle);
        if (begun > 0) add(end.length - begun, read.length);
      }
    }
  }
  return found;
}
