/**
 * `docs({ q })`'s ranking, stated so it can be argued with: a recipe scores the query words it
 * contains — 3 in name, title or aliases, 2 in description, 1 in body — each word once. A body of
 * more than `TYPICAL_WORDS` different words gives less for each: a long reference holds every word.
 * The best positive score is the hit, and one too long to show whole is answered by its parts. With none, the nearest names by edit distance are offered,
 * so a miss is never an empty answer while any recipe exists.
 */

import type { RecipePart } from './recipe-parts';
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
const MAX_PARTS_CHARS = 6_000;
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
