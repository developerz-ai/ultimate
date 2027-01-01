// What `docs` finds: the recipe a query means, and the part of one a query or a link means.
//
// The ranking, stated so it can be argued with: a recipe scores the query words it contains — 3 in
// name, title or aliases, 2 in description, 1 in body — each word once. A body of more than
// `TYPICAL_WORDS` different words gives less for each: a long reference holds every word. The best
// positive score is the hit, and one too long to show whole is answered by its parts. With none, the
// nearest names by edit distance are offered, so a miss is never an empty answer while any recipe
// exists.
//
// A part is a heading with the text under it, and the anchor a link to it carries
// (`docs://ref/errors#x_resource_busy`). Read only of an app's OWN recipes: a caller's text may be
// marked as a whole (an untrusted fence), and a part has no mark.

import { cutText, nearestName } from '@ultimat3/core';
import type { McpRecipe } from './recipes';
import { renderRecipe, uriOf } from './recipes';

const NEAREST = 3;
/** A recipe name is a few dozen characters; a longer probe is no nearer to one for its tail. */
const MAX_PROBE_LENGTH = 64;
const MAX_PROBES = 16;
/** `docs`' schema refuses a longer `q`; `words` and `closeness` stay linear below it and above. */
export const MAX_QUERY_LENGTH = 1000;
/** Different words in the body of a long recipe; a reference of every error code has over 1,000. */
const TYPICAL_WORDS = 400;
/** The longest doc a search answers whole, in characters: about 4,000 tokens nobody asked to read. */
export const MAX_INLINE_CHARS = 16_000;
/** What a search shows of a longer one: parts of it, this many characters at most and this many. */
export const MAX_PARTS_CHARS = 6_000;
const MAX_PARTS = 5;
/** Different words under one heading of a reference. */
const TYPICAL_PART_WORDS = 60;

const words = (text: string): ReadonlySet<string> =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 2),
  );

export interface RecipeRanking {
  /** Positive scores, best first, ties by name. Empty is a miss. */
  readonly matches: readonly McpRecipe[];
  /** On a miss: the closest names. Empty only when there are no recipes at all. */
  readonly nearest: readonly McpRecipe[];
}

export function rankRecipes(recipes: readonly McpRecipe[], q: string): RecipeRanking {
  const asked = [...words(q)];
  const scored = recipes
    .map((recipe) => ({ recipe, score: scoreOf(recipe, asked) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || byName(a.recipe, b.recipe));
  if (scored.length > 0) return { matches: scored.map((entry) => entry.recipe), nearest: [] };
  const target = q.toLowerCase().trim();
  const nearest = recipes
    .map((recipe) => ({ recipe, distance: closeness(recipe, target, asked) }))
    .sort((a, b) => a.distance - b.distance || byName(a.recipe, b.recipe))
    .slice(0, NEAREST)
    .map((entry) => entry.recipe);
  return { matches: [], nearest };
}

/** Ties by name, then by URI: one name may sit in two sections. */
const byName = (a: McpRecipe, b: McpRecipe): number =>
  a.name.localeCompare(b.name) || uriOf(a).localeCompare(uriOf(b));

const aliasText = (recipe: McpRecipe): string => (recipe.aliases ?? []).join(' ');

function scoreOf(recipe: McpRecipe, asked: readonly string[]): number {
  const named = words(`${recipe.name} ${recipe.title} ${aliasText(recipe)}`);
  const described = words(recipe.description);
  const body = words(renderRecipe(recipe));
  const inBody = Math.min(1, TYPICAL_WORDS / Math.max(1, body.size));
  let score = 0;
  for (const word of asked) {
    if (named.has(word)) score += 3;
    else if (described.has(word)) score += 2;
    else if (body.has(word)) score += inBody;
  }
  return score;
}

/**
 * The parts of a long doc that hold the query's words, best first: `shown` fit an answer, `named`
 * are the next few. Ties keep the order of the doc.
 */
export function matchingParts(
  parts: readonly RecipePart[],
  q: string,
): { readonly shown: readonly RecipePart[]; readonly named: readonly RecipePart[] } {
  const asked = [...words(q)];
  const scored = parts
    .map((part) => ({ part, score: partScore(part, asked) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
  const shown: RecipePart[] = [];
  const named: RecipePart[] = [];
  let length = 0;
  for (const { part } of scored) {
    if (shown.length < MAX_PARTS && length + part.own.length <= MAX_PARTS_CHARS) {
      shown.push(part);
      length += part.own.length;
    } else if (named.length < NEAREST) named.push(part);
  }
  return { shown, named };
}

function partScore(part: RecipePart, asked: readonly string[]): number {
  const heading = words(part.heading);
  const body = words(part.own);
  const inBody = Math.min(1, TYPICAL_PART_WORDS / Math.max(1, body.size));
  return asked.reduce(
    (score, word) => score + (heading.has(word) ? 3 : body.has(word) ? inBody : 0),
    0,
  );
}

/**
 * The smallest edit distance from the query, or any of its words, to the name or a title or alias
 * word.
 * Bounded: the query is caller input and the distance is |probe| x |candidate|, so only the first
 * `MAX_PROBES` words count, each cut to `MAX_PROBE_LENGTH`, and a pair whose lengths already differ
 * by the best distance found is skipped — it cannot beat it.
 */
function closeness(recipe: McpRecipe, target: string, asked: readonly string[]): number {
  const candidates = [recipe.name, ...words(`${recipe.title} ${aliasText(recipe)}`)].map(clamped);
  const probes = [target, ...asked.slice(0, MAX_PROBES)].map(clamped);
  let best = Number.POSITIVE_INFINITY;
  for (const probe of probes) {
    for (const candidate of candidates) {
      if (Math.abs(probe.length - candidate.length) >= best) continue;
      best = Math.min(best, distance(probe, candidate));
    }
  }
  return best;
}

const clamped = (text: string): string => text.slice(0, MAX_PROBE_LENGTH);

/** Levenshtein, two rows. */
function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current.push(
        Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost),
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

export interface RecipePart {
  /** As a Markdown host spells it: lowercase, words joined by `-`, a repeated one numbered. */
  readonly anchor: string;
  /** The whole of it, number and all, as a Markdown host links to the heading. */
  readonly slug: string;
  readonly heading: string;
  /** From the heading to the next one of its level or above: what a link to it reads. */
  readonly text: string;
  /** From the heading to the next one of any level: no line is in two parts. */
  readonly own: string;
}

/** The longest anchor a part has, its number aside: a longer heading's is the start of its slug. */
const MAX_ANCHOR_LENGTH = 200;
/** What a caller sends past this is no link of ours, percent signs and all, and is not worked on. */
const MAX_ASKED_LENGTH = 4_000;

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

/** A run of three or more, and what the line says after it. */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/s;

/** The fence still open after `line`: a closing one is of its kind, as long, and says nothing more. */
function fenceAfter(line: string, open: string | undefined): string | undefined {
  const [, mark = '', said = ''] = FENCE.exec(line) ?? [];
  if (mark === '') return open;
  // A line of code such as ```` ```a``` ```` opens nothing.
  if (open === undefined) return mark[0] === '`' && said.includes('`') ? undefined : mark;
  const closes = mark[0] === open[0] && mark.length >= open.length && said.trim() === '';
  return closes ? undefined : open;
}

interface Heading {
  readonly at: number;
  readonly level: number;
  readonly heading: string;
  readonly slug: string;
}

/** Each name once: one already given gets a number after it, as a repeated heading's link does. */
function once(): (name: string) => string {
  /** Every name given, and the last number tried after it. */
  const given = new Map<string, number>();
  return (name) => {
    let own = name;
    while (given.has(own)) {
      const times = (given.get(name) ?? 0) + 1;
      given.set(name, times);
      own = `${name}-${String(times)}`;
    }
    given.set(own, 0);
    return own;
  };
}

/** Every heading, and the anchor of each: both from one list of names, so none has another's. */
function headingsOf(lines: readonly string[]): readonly (Heading & { readonly anchor: string })[] {
  const found: Heading[] = [];
  const named = once();
  let fence: string | undefined;
  lines.forEach((line, at) => {
    const before = fence;
    fence = fenceAfter(line, fence);
    const heading = before === undefined && fence === undefined ? headingOf(line) : undefined;
    if (heading === undefined) return;
    found.push({
      at,
      level: heading.level,
      heading: heading.words,
      slug: named(anchorOf(heading.words)),
    });
  });
  // After every slug has its name: a short anchor that took one would be another heading's link.
  return found.map((heading) => {
    const whole = anchorOf(heading.heading).length <= MAX_ANCHOR_LENGTH;
    const anchor = whole ? heading.slug : named(cutText(heading.slug, MAX_ANCHOR_LENGTH));
    return { ...heading, anchor };
  });
}

export function partsOf(markdown: string): readonly RecipePart[] {
  const lines = markdown.split('\n');
  const headings = headingsOf(lines);
  const until = (from: number, to: number): string =>
    `${lines.slice(from, to).join('\n').trimEnd()}\n`;
  /** By level, the line of the nearest heading below the one looked at: found from the last one up. */
  const below = new Map<number, number>();
  const parts: RecipePart[] = [];
  let next = lines.length;
  for (const { at, level, heading, slug, anchor } of [...headings].reverse()) {
    let end = lines.length;
    for (const [other, line] of below) if (other <= level) end = Math.min(end, line);
    const ownEnd = next;
    // Cut out when it is read: a link reads one part, and a search the lines of its own alone.
    parts.push({
      anchor,
      slug,
      heading,
      get text() {
        return until(at, end);
      },
      get own() {
        return until(at, ownEnd);
      },
    });
    below.set(level, at);
    next = at;
  }
  return parts.reverse();
}

/** An anchor as a caller sends it, in the spelling a part's has; empty names no part. */
function asked(anchor: string): string {
  if (anchor.length > MAX_ASKED_LENGTH) return '';
  try {
    return anchorOf(decodeURIComponent(anchor));
  } catch {
    // A stray `%`: the anchor as it stands.
    return anchorOf(anchor);
  }
}

export const partAt = (parts: readonly RecipePart[], anchor: string): RecipePart | undefined => {
  const wanted = asked(anchor);
  if (wanted === '') return undefined;
  return parts.find((part) => part.anchor === wanted || part.slug === wanted);
};

/** The part a mistyped anchor most likely meant, or nothing. */
export const nearestPart = (
  parts: readonly RecipePart[],
  anchor: string,
): RecipePart | undefined => {
  const close = nearestName(
    cutText(asked(anchor), MAX_ANCHOR_LENGTH),
    parts.map((part) => part.anchor),
  );
  return parts.find((part) => part.anchor === close);
};
