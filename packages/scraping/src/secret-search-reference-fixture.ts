// The slow search for a secret in a text, as 33.6.0 shipped it, for `secret-search-differential.test.ts`:
// `secret-search.ts` is the fast one. Both take the same needles; what is done with them is on its own here.

import type { Needle, Stretch } from './secret-search';
import { referenceSpellingsIn } from './secret-spellings-reference-fixture';

type Said = ReturnType<ReturnType<typeof referenceSpellingsIn>>[number];

const SIGN = /^[%&\\+]$/;
const IN_BASE64 = /^[\w+/-]$/;
const isNothing = ({ text, cut }: Said): boolean => text === '' && cut !== true;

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
  const spellingsAt = referenceSpellingsIn(text);
  const wanted = new Map<number, readonly Said[]>();
  const base64 = new Map<number, number>();
  for (let at = 0; at < text.length; at += 1) {
    if (!SIGN.test(text.charAt(at))) continue;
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
export function referenceFinderOf(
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
