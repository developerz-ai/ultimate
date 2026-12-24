// What a type was before optional members were added INSIDE it: its text with some of them taken
// out again. The lock holds a digest of the recorded text and nothing else, so "only optional
// members were added" is proven by finding the text that hashes to it — never read off a guess.

import { closing, memberOf, shortDigest, splitAt } from './public-api-shape-words';

/** One optional member a reader of the type is handed as part of an object: `words[from..to)`. */
export interface OptionalSpan {
  readonly name: string;
  readonly from: number;
  readonly to: number;
}

/** A type's tokens and the optional members in it that may be new. The tree's side only. */
export interface Leaner {
  readonly words: readonly string[];
  readonly spans: readonly OptionalSpan[];
}

/** The most texts tried for one type; past it the change stays a break, said and never guessed. */
const MAX_FORMS = 4_096;

const ATOMS = new Set(
  'null undefined string number boolean bigint symbol true false never void'.split(' '),
);
const LITERAL = /^(?:"(?:[^"\\]|\\.)*"|\d[\w.]*)$/;

type Range = readonly [from: number, to: number];

/** `words[from..to)` split at every depth-0 `separator`, as ranges; empty parts dropped. */
function rangesAt(words: readonly string[], [from, to]: Range, separator: string): Range[] {
  const out: Range[] = [];
  let at = from;
  for (const part of splitAt(words.slice(from, to), separator)) {
    while (words[at] === separator) at += 1;
    out.push([at, at + part.length]);
    at += part.length;
  }
  return out;
}

/** What an arm declares: its member names, `[]` for `null` or a literal, `undefined` when unread. */
interface Read {
  readonly names: readonly string[] | undefined;
  readonly spans: readonly OptionalSpan[];
}
const UNREAD: Read = { names: undefined, spans: [] };

/** An interface named as an arm → its member names (`names …` lines). One not here is unread. */
export type Named = ReadonlyMap<string, readonly string[]>;

function objectAt(words: readonly string[], [from, to]: Range, named: Named): Read {
  const members = rangesAt(words, [from + 1, to - 1], ';').map((range) => {
    const [name, code] = memberOf(words.slice(...range));
    return { name, range, optional: code.startsWith('?') };
  });
  // An index, call or mapped signature types every other name too, so a new one is not only added.
  if (members.some((one) => one.name.startsWith('#'))) return UNREAD;
  const names = members.map((one) => one.name);
  const spans = members.flatMap(({ name, range: [start, end], optional }) => {
    const colon = rangesAt(words, [start, end], ':')[0]?.[1] ?? end;
    // `name ( … )` and `name < T > ( … )` are methods: what a call takes is not read inside.
    const typed = words[colon] === ':' && !words.slice(start, colon).includes('(');
    const inside = typed ? readAt(words, [colon + 1, end], named).spans : [];
    const once = names.filter((one) => one === name).length === 1;
    return optional && once ? [{ name, from: start, to: end + 1 }, ...inside] : inside;
  });
  return { names, spans };
}

/** Arms of a union or an intersection. One's new name must be no sibling's, and every one read. */
function armsAt(words: readonly string[], arms: readonly Range[], named: Named): Read {
  const read = arms.map((arm) => readAt(words, arm, named));
  if (read.some((one) => one.names === undefined)) return UNREAD;
  return {
    names: read.flatMap((one) => one.names ?? []),
    // `"error" in r` told two arms apart by a name only one had: on the other too, it no longer does.
    spans: read.flatMap((one, at) => {
      const others = new Set(read.flatMap((two, i) => (i === at ? [] : (two.names ?? []))));
      return one.spans.filter((span) => !others.has(span.name));
    }),
  };
}

/**
 * The object literals a VALUE of this type hands its reader, through `|`, `&`, `( )` and `[ ]`. A
 * `named` interface is read for its names, never its spans: it is judged as its own symbol. Any other
 * form — a call, `keyof`, a condition, a type's argument — is unread, and so is a union with it.
 */
function readAt(words: readonly string[], range: Range, named: Named): Read {
  const [from, to] = range;
  if (from >= to) return UNREAD;
  for (const separator of ['|', '&']) {
    const arms = rangesAt(words, range, separator);
    if (arms.length > 1) return armsAt(words, arms, named);
    const [only] = arms;
    if (only !== undefined && only[0] !== from) return readAt(words, only, named);
  }
  const first = words[from] ?? '';
  if (first === 'readonly') return readAt(words, [from + 1, to], named);
  if (to - from > 2 && words[to - 1] === ']' && words[to - 2] === '[') {
    return { names: [], spans: readAt(words, [from, to - 2], named).spans };
  }
  if ((first === '{' || first === '(') && closing(words, from) === to - 1) {
    return first === '{' ? objectAt(words, range, named) : readAt(words, [from + 1, to - 1], named);
  }
  if (to - from === 1 && (ATOMS.has(first) || LITERAL.test(first))) return { names: [], spans: [] };
  if (to - from === 1 && named.has(first)) return { names: named.get(first), spans: [] };
  return UNREAD;
}

/** `words`, whose type starts at `from`; `undefined` when nothing in it can have been added. */
export function leanerOf(
  words: readonly string[],
  from: number,
  named: Named = new Map(),
): Leaner | undefined {
  const { spans } = readAt(words, [from, words.length], named);
  return spans.length === 0 ? undefined : { words, spans };
}

/** `name ? : type`, a property — never a method — as one member's `Leaner`. */
export function leanerMember(member: readonly string[]): Leaner | undefined {
  const colon = splitAt(member, ':')[0]?.length ?? member.length;
  if (member[colon] !== ':' || member.slice(0, colon).includes('(')) return undefined;
  return leanerOf(member, colon + 1);
}

const without = (words: readonly string[], spans: readonly OptionalSpan[]): string[] =>
  words.filter((_, at) => !spans.some((span) => at >= span.from && at < span.to));

const nested = (spans: readonly OptionalSpan[]): boolean =>
  spans.some((a) => spans.some((b) => a !== b && a.from <= b.from && b.to <= a.to));

/** Every choice of `size` of `spans`, in order. */
function* choices(
  spans: readonly OptionalSpan[],
  size: number,
  start = 0,
): Generator<readonly OptionalSpan[]> {
  if (size === 0) return yield [];
  for (let at = start; at <= spans.length - size; at += 1) {
    const one = spans[at];
    if (one === undefined) continue;
    for (const rest of choices(spans, size - 1, at + 1)) yield [one, ...rest];
  }
}

/**
 * The names of the optional members whose removal gives a text `matches` accepts, fewest first;
 * `undefined` when none does within `MAX_FORMS` texts.
 */
export function addedInside(
  leaner: Leaner | undefined,
  matches: (words: readonly string[]) => boolean,
): readonly string[] | undefined {
  if (leaner === undefined) return undefined;
  let tried = 0;
  for (let size = 1; size <= leaner.spans.length; size += 1) {
    for (const dropped of choices(leaner.spans, size)) {
      tried += 1;
      if (tried > MAX_FORMS) return undefined;
      if (nested(dropped)) continue;
      if (matches(without(leaner.words, dropped))) return dropped.map((span) => span.name);
    }
  }
  return undefined;
}

export const textDigest = (words: readonly string[]): string => shortDigest(words.join(' '));
