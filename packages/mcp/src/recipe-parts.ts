// The parts of a recipe's Markdown: each heading with the text under it, and the anchor a link to it
// carries (`docs://ref/errors#x_resource_busy`). Read by `docs` alone, and only of an app's OWN
// recipes: a caller's text may be marked as a whole (an untrusted fence), and a part has no mark.

import { nearestName } from '@ultimat3/core';

export interface RecipePart {
  /** As a Markdown host spells it: lowercase, words joined by `-`, a repeated one numbered. */
  readonly anchor: string;
  readonly heading: string;
  /** From the heading to the next one of its level or above: what a link to it reads. */
  readonly text: string;
  /** From the heading to the next one of any level: no line is in two parts. */
  readonly own: string;
}

/** Longer than any heading: a longer anchor names none, and is not worked on. */
const MAX_ANCHOR_LENGTH = 200;

const anchorOf = (heading: string): string =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\- ]/gu, '')
    .trim()
    .replaceAll(' ', '-');

/** The level and words of an ATX heading line, or nothing. */
function headingOf(line: string): { readonly level: number; readonly words: string } | undefined {
  let level = 0;
  while (line[level] === '#') level += 1;
  const after = line[level];
  if (level === 0 || level > 6 || (after !== ' ' && after !== '\t')) return undefined;
  const words = line.slice(level).trim();
  let end = words.length;
  while (words[end - 1] === '#') end -= 1;
  // A closing run of `#` stands apart from the words: `C#` keeps its own.
  const closed = end === 0 || words[end - 1] === ' ' ? words.slice(0, end).trim() : words;
  return closed === '' ? undefined : { level, words: closed };
}

const FENCE = /^ {0,3}(```|~~~)/;

export function partsOf(markdown: string): readonly RecipePart[] {
  const lines = markdown.split('\n');
  const found: { at: number; level: number; heading: string; anchor: string }[] = [];
  const seen = new Map<string, number>();
  let fence: string | undefined;
  lines.forEach((line, at) => {
    const mark = FENCE.exec(line)?.[1];
    if (mark !== undefined && (fence === undefined || fence === mark)) {
      fence = fence === undefined ? mark : undefined;
      return;
    }
    const heading = fence === undefined ? headingOf(line) : undefined;
    if (heading === undefined) return;
    const anchor = anchorOf(heading.words);
    const times = seen.get(anchor) ?? 0;
    seen.set(anchor, times + 1);
    found.push({
      at,
      level: heading.level,
      heading: heading.words,
      anchor: times === 0 ? anchor : `${anchor}-${String(times)}`,
    });
  });
  const until = (from: number, to: number | undefined): string =>
    `${lines.slice(from, to).join('\n').trimEnd()}\n`;
  return found.map(({ at, level, heading, anchor }, index) => ({
    anchor,
    heading,
    text: until(at, found.slice(index + 1).find((next) => next.level <= level)?.at),
    own: until(at, found[index + 1]?.at),
  }));
}

/** An anchor as a caller sends it, in the spelling `RecipePart.anchor` has. */
function asked(anchor: string): string {
  if (anchor.length > MAX_ANCHOR_LENGTH) return '';
  try {
    return anchorOf(decodeURIComponent(anchor));
  } catch {
    // A stray `%`: the anchor as it stands.
    return anchorOf(anchor);
  }
}

export const partAt = (parts: readonly RecipePart[], anchor: string): RecipePart | undefined => {
  const wanted = asked(anchor);
  return parts.find((part) => part.anchor === wanted);
};

/** The part a mistyped anchor most likely meant, or nothing. */
export const nearestPart = (
  parts: readonly RecipePart[],
  anchor: string,
): RecipePart | undefined => {
  const close = nearestName(
    asked(anchor),
    parts.map((part) => part.anchor),
  );
  return parts.find((part) => part.anchor === close);
};
