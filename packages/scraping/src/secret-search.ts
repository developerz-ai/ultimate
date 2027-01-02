// Where a secret stands in a text, whichever way its characters are written there
// (`secret-spellings.ts`). One pass over the escapes of the text, so a long one costs its length.
//
// The places are those of the text as it came, so nothing is taken for an escape that begins before the
// secret does: `100%41caf%C3%A9` holds `41café`. Base64 is the one other way a value is looked for;
// hashed, in hex, or with markup or a line break inside it, it is not.

import type { Said } from './secret-spellings';
import { isNothing, opens, readOnce, spellingsIn } from './secret-spellings';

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

const ADDRESS_ESCAPE = /%[\da-f]{2}/gi;
/** Escapes in escapes, as `secret-spellings.ts` reads a text. */
const MOST_READINGS = 3;
const IN_BASE64 = /^[\w+/-]$/;

/**
 * `value`, and what it stands for when it is itself written for an address, HTML or JSON. The digits
 * of its `%2f` are the same in either case. A `+` in it is a plus: `ab+cd` is not `ab cd`, unless
 * the value is an address's by another sign.
 */
function readings(value: string): readonly string[] {
  const all = new Set([value]);
  const isAddress = value.search(ADDRESS_ESCAPE) !== -1;
  for (const text of isAddress ? [value, value.replaceAll('+', ' ')] : [value]) {
    let read = text;
    for (let times = 0; times < MOST_READINGS; times += 1) {
      read = readOnce(read);
      if (read !== text) all.add(read);
    }
  }
  if (isAddress) {
    all.add(value.replace(ADDRESS_ESCAPE, (said) => said.toUpperCase()));
    all.add(value.replace(ADDRESS_ESCAPE, (said) => said.toLowerCase()));
  }
  return [...all];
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
  const needles = [
    ...readings(bare).map((text) => ({ text, before: 0, after: 0 })),
    ...inBase64(bare),
  ];
  const byText = new Map(needles.map((needle) => [needle.text, needle]));
  return [...byText.values()].filter(({ text }) => text.length >= floor);
}

/** How many of the first characters of `needle` the text ends with. */
function begunAtEnd(text: string, needle: string): number {
  let length = Math.min(text.length, needle.length - 1);
  while (length > 0 && !text.endsWith(needle.slice(0, length))) length -= 1;
  return length;
}

/** So much of a needle, with a character of it to come. */
interface Part {
  readonly needle: Needle;
  readonly done: number;
  /** The same needle with one more character, and so on. */
  readonly all: readonly Part[];
}

const partsOf = (needle: Needle): readonly Part[] => {
  const all: Part[] = [];
  for (let done = 0; done < needle.text.length; done += 1) all.push({ needle, done, all });
  return all;
};

interface Escapes {
  readonly at: (place: number) => readonly Said[];
  /** Those that may be a wanted character, or stand for none, by where they stand, in that order. */
  readonly wanted: ReadonlyMap<number, readonly Said[]>;
  /** Where one of a character of base64 begins, by where it ends: it may be of any length. */
  readonly base64: ReadonlyMap<number, number>;
}

const isOfBase64 = (said: Said): boolean => IN_BASE64.test(said.text);

function escapesIn(text: string, chars: { has(char: string): boolean }, cut: boolean): Escapes {
  const spellingsAt = spellingsIn(text);
  const wanted = new Map<number, readonly Said[]>();
  const base64 = new Map<number, number>();
  for (let at = 0; at < text.length; at += 1) {
    if (!opens(text.charCodeAt(at))) continue;
    const spellings = spellingsAt(at);
    const said = spellings.filter(
      (each) => chars.has(each.text.charAt(0)) || isNothing(each) || (cut && each.cut === true),
    );
    if (said.length > 0) wanted.set(at, said);
    for (const each of spellings) {
      if (isOfBase64(each) && !base64.has(each.to)) base64.set(each.to, at);
    }
  }
  return { at: spellingsAt, wanted, base64 };
}

/** `from` and `to`, with the characters of base64 beside them where those carry bits of the needle. */
function around(
  text: string,
  escapes: Escapes,
  from: number,
  to: number,
  { before, after }: Needle,
): Stretch {
  const isPlain = (at: number): boolean => IN_BASE64.test(text.charAt(at));
  const start =
    before === 0 ? from : (escapes.base64.get(from) ?? (isPlain(from - 1) ? from - 1 : from));
  if (after === 0) return { from: start, to };
  const ends = escapes.at(to).flatMap((said) => (isOfBase64(said) ? said.to : []));
  return { from: start, to: Math.max(isPlain(to) ? to + 1 : to, ...ends) };
}

/**
 * Finds every stretch of a text that one of `needles` covers, in no order, overlaps and all. `cut`:
 * the text was held to a cap, so one that only begins at its end counts.
 */
export function finderOf(
  needles: readonly Needle[],
): (text: string, cut: boolean) => readonly Stretch[] {
  /** What each character would carry on. */
  const awaiting = new Map<string, Part[]>();
  const parts = needles.map(partsOf);
  for (const part of parts.flat()) {
    const char = part.needle.text.charAt(part.done);
    const known = awaiting.get(char);
    if (known === undefined) awaiting.set(char, [part]);
    else known.push(part);
  }

  return (text, cut) => {
    const found: Stretch[] = [];
    const escapes = escapesIn(text, awaiting, cut);
    const { wanted } = escapes;
    const add = (from: number, to: number, needle: Needle): void => {
      found.push(around(text, escapes, from, to, needle));
    };
    for (const needle of needles) {
      const { text: value } = needle;
      // Written out in full, without one escape.
      for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
        add(at, at + value.length, needle);
      }
      const begun = cut ? begunAtEnd(text, value) : 0;
      if (begun > 0) add(text.length - begun, text.length, needle);
    }

    /** At an escape still ahead: the parts that stand before it, each from its earliest place. */
    const waiting = new Map<number, { readonly part: Part; from: number }[]>();
    const wait = (at: number, part: Part, from: number): void => {
      const there = waiting.get(at);
      const known = there?.find((each) => each.part === part);
      if (known !== undefined) known.from = Math.min(from, known.from);
      else if (there !== undefined) there.push({ part, from });
      else waiting.set(at, [{ part, from }]);
    };
    /** `length` more characters of the needle stand before `to`: on to the next escape, or its end. */
    const goOn = ({ needle, done, all }: Part, length: number, from: number, to: number): void => {
      const value = needle.text;
      let count = done + length;
      let at = to;
      while (count < value.length && text[at] === value[count] && !wanted.has(at)) {
        at += 1;
        count += 1;
      }
      const next = all[count];
      if (next === undefined || (cut && at >= text.length)) add(from, at, needle);
      else if (wanted.has(at)) wait(at, next, from);
    };
    /** Behind the last escape. */
    let free = 0;
    for (const [at, said] of wanted) {
      // A needle may also begin here, or in the letters between the last escape and this one.
      const begin = (part: Part): void => {
        const { needle, done } = part;
        if (done > at - free || !needle.text.startsWith(text.slice(at - done, at))) return;
        wait(at, part, at - done);
      };
      awaiting.get(text.charAt(at))?.forEach(begin);
      for (const each of said) awaiting.get(each.text.charAt(0))?.forEach(begin);
      const isCut = cut && said.some((each) => each.cut === true);
      // It says nothing of which character is next, so any part may stand in front of it.
      if (isCut || said.some(isNothing)) {
        for (const all of parts) all.slice(0, at - free + 1).forEach(begin);
      }
      for (const { part, from } of waiting.get(at) ?? []) {
        const { needle, done } = part;
        if (text[at] === needle.text[done]) goOn(part, 1, from, at + 1);
        for (const each of said) {
          if (each.text === '' && !isNothing(each)) continue;
          if (needle.text.startsWith(each.text, done)) {
            goOn(part, each.text.length, from, each.to);
          }
        }
        if (isCut && done > 0) add(from, text.length, needle);
      }
      waiting.delete(at);
      free = at + 1;
    }
    return found;
  };
}
