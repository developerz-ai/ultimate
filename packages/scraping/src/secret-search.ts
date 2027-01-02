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

/** A part that stands in the text, its first character at `from`. */
interface Begun {
  readonly part: Part;
  readonly from: number;
}

/** Each part once, from its earliest place: those before it are in the same stretch. */
function earliest(begun: readonly Begun[]): Iterable<Begun> {
  if (begun.length < 2) return begun;
  const byPart = new Map<Part, Begun>();
  for (const each of begun) {
    const known = byPart.get(each.part);
    if (known === undefined || each.from < known.from) byPart.set(each.part, each);
  }
  return byPart.values();
}

/** Whether what `part` has done stands right before `at`. From its end: most differ there. */
const standsBefore = (text: string, at: number, { needle, done }: Part): boolean => {
  for (let back = 1; back <= done; back += 1) {
    if (text.charCodeAt(at - back) !== needle.text.charCodeAt(done - back)) return false;
  }
  return true;
};

const isOfBase64 = (said: Said): boolean => IN_BASE64.test(said.text);

/** Where the next escape may begin, or the end of the text. */
function nextSign(text: string, from: number): number {
  let at = from;
  while (at < text.length && !opens(text.charCodeAt(at))) at += 1;
  return at;
}

/** A stretch with the characters of base64 beside it, where those carry bits of the needle. */
function widened(
  text: string,
  spellingsAt: (at: number) => readonly Said[],
): (from: number, to: number, needle: Needle) => Stretch {
  const isPlain = (at: number): boolean => IN_BASE64.test(text.charAt(at));
  /** Where an escape for one of them begins, by where it ends: it may be of any length. */
  let begins: Map<number, number> | undefined;
  const beginsOf = (): ReadonlyMap<number, number> => {
    if (begins !== undefined) return begins;
    begins = new Map();
    for (let at = nextSign(text, 0); at < text.length; at = nextSign(text, at + 1)) {
      for (const said of spellingsAt(at)) {
        if (isOfBase64(said) && !begins.has(said.to)) begins.set(said.to, at);
      }
    }
    return begins;
  };
  return (from, to, { before, after }) => {
    const start =
      before === 0 ? from : (beginsOf().get(from) ?? from - (isPlain(from - 1) ? 1 : 0));
    if (after === 0) return { from: start, to };
    const ends = spellingsAt(to).flatMap((said) => (isOfBase64(said) ? said.to : []));
    return { from: start, to: Math.max(isPlain(to) ? to + 1 : to, ...ends) };
  };
}

/** What each character would carry on, the shortest first. */
function awaitingOf(parts: readonly (readonly Part[])[]): ReadonlyMap<number, readonly Part[]> {
  const awaiting = new Map<number, Part[]>();
  const longest = parts.reduce((most, all) => Math.max(most, all.length), 0);
  for (let done = 0; done < longest; done += 1) {
    for (const all of parts) {
      const part = all[done];
      if (part === undefined) continue;
      const code = part.needle.text.charCodeAt(done);
      const known = awaiting.get(code);
      if (known === undefined) awaiting.set(code, [part]);
      else known.push(part);
    }
  }
  return awaiting;
}

/**
 * Finds every stretch of a text that one of `needles` covers, in no order. One inside another of the
 * same needle may be left out. `cut`: the text was held to a cap, so one that only begins at its end
 * counts.
 */
export function finderOf(
  needles: readonly Needle[],
): (text: string, cut: boolean) => readonly Stretch[] {
  const parts = needles.map(partsOf);
  const awaiting = awaitingOf(parts);

  return (text, cut) => {
    const found: Stretch[] = [];
    const spellingsAt = spellingsIn(text);
    const widen = widened(text, spellingsAt);
    const add = (from: number, to: number, needle: Needle): void => {
      found.push(widen(from, to, needle));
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

    /** At a sign still ahead: the parts that stand before it. */
    const waiting = new Map<number, Begun[]>();
    /** `length` more characters of the needle stand before `to`: on to the next sign, or its end. */
    const goOn = ({ needle, done, all }: Part, length: number, from: number, to: number): void => {
      const value = needle.text;
      let count = done + length;
      let end = to;
      let code = text.charCodeAt(end);
      while (count < value.length && code === value.charCodeAt(count) && !opens(code)) {
        end += 1;
        count += 1;
        code = text.charCodeAt(end);
      }
      const next = all[count];
      if (next === undefined || (cut && end >= text.length)) {
        add(from, end, needle);
        return;
      }
      if (!opens(code)) return;
      const there = waiting.get(end);
      if (there === undefined) waiting.set(end, [{ part: next, from }]);
      else there.push({ part: next, from });
    };

    /** The sign that is read, what it may stand for, and the place behind the one before it. */
    let at = 0;
    let spellings: readonly Said[] = [];
    let isCut = false;
    let free = 0;
    const carryOn = (part: Part, from: number): void => {
      const { needle, done } = part;
      const code = needle.text.charCodeAt(done);
      if (text.charCodeAt(at) === code) goOn(part, 1, from, at + 1);
      for (const said of spellings) {
        const { length } = said.text;
        if (length === 0 ? !isNothing(said) : said.text.charCodeAt(0) !== code) continue;
        if (length < 2 || needle.text.startsWith(said.text, done)) {
          goOn(part, length, from, said.to);
        }
      }
      if (isCut && done > 0) add(from, text.length, needle);
    };
    /** Those that begin here, or in the letters between the sign before and this one. */
    const begin = (shortestFirst: readonly Part[] = []): void => {
      for (const part of shortestFirst) {
        if (part.done > at - free) break;
        if (standsBefore(text, at, part)) carryOn(part, at - part.done);
      }
    };
    for (at = nextSign(text, 0); at < text.length; at = nextSign(text, at + 1)) {
      spellings = spellingsAt(at);
      isCut = cut && spellings.some((said) => said.cut === true);
      const here = waiting.get(at);
      if (here !== undefined) {
        for (const { part, from } of earliest(here)) carryOn(part, from);
        waiting.delete(at);
      }
      if (isCut || spellings.some(isNothing)) {
        // That says nothing of which character is next, so any part may stand in front of it.
        for (const all of parts) begin(all);
      } else {
        begin(awaiting.get(text.charCodeAt(at)));
        for (const said of spellings) begin(awaiting.get(said.text.charCodeAt(0)));
      }
      free = at + 1;
    }
    return found;
  };
}
