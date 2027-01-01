/**
 * `docs` — recipes for clients that ignore resources: `{}` lists (JSON, or a text map grouped by
 * section), `{ name }` / `{ uri }` reads one, or with an `#anchor` one heading of it; `{ q }` inlines
 * the best match, an error code's heading or the matching parts of a long doc, or names the nearest.
 *
 * Gated per recipe by the tools it names, so hidden and unknown are one miss (an error, or with
 * `miss: 'closest'` the nearest URIs); a caller's own recipes are marked `source: 'caller'`.
 */

import { FRAMEWORK_CODE, renderCauseValue, UltimateError } from '@ultimat3/core';
import {
  MAX_INLINE_CHARS,
  MAX_PARTS_CHARS,
  MAX_QUERY_LENGTH,
  matchingParts,
  nearestPart,
  partAt,
  partsOf,
  rankRecipes,
} from './recipe-search';
import type { RecipeTarget } from './recipe-target';
import type { McpRecipe } from './recipes';
import {
  assertSection,
  recipeKey,
  recipeVisible,
  renderRecipe,
  sectionOf,
  uriOf,
  uriOfKey,
} from './recipes';
import type { AnyMcpTool, McpCaller, McpToolResult } from './registry';

export const DOCS_TOOL = 'docs';
/** How many URIs a missed `docs({ name })` / `docs({ uri })` offers. */
const CLOSEST = 3;

/** A caller's own recipes, asked per call — a tenant's runbooks beside the app's. */
export type ExtraRecipes = (
  caller: McpCaller,
) => Promise<readonly McpRecipe[]> | readonly McpRecipe[];

/** How `docs` presents itself: the app's own description, and the shape `docs({})` answers. */
export interface DocsToolOptions {
  /** Replaces the default tool description. */
  readonly description?: string;
  /**
   * `'json'` (default): `{ recipes: [{ name, title, description, uri, source }] }` — `name` is the
   * bare name, so outside `recipes` read by `uri` or `<section>/<name>`. `'map'`: plain
   * text, one `# <section>` heading per section, then one `<uri>  <title>` line per recipe.
   */
  readonly index?: 'json' | 'map';
  /**
   * A `{ name }` / `{ uri }` miss. `'error'` (default): `X_MCP_TOOL_UNKNOWN`, pointing at `docs({})`
   * (with the tenant the call named, on a `tenant:` server).
   * `'closest'`: a text answer, `No doc at that URI. Closest:` (`No doc named "<name>".` for a
   * name) with up to three URIs this caller can read, then `Full list: docs({})`, tenant likewise.
   */
  readonly miss?: 'error' | 'closest';
}

/** One recipe this caller may follow, and where it came from. */
export interface SourcedRecipe {
  readonly recipe: McpRecipe;
  readonly source: 'app' | 'caller';
}

/** The app's recipes, then the caller's (a URI the app holds is never shadowed), all gated. */
export async function recipesFor(
  recipes: readonly McpRecipe[],
  extra: ExtraRecipes | undefined,
  target: RecipeTarget,
  caller: McpCaller,
): Promise<readonly SourcedRecipe[]> {
  const taken = new Set(recipes.map(uriOf));
  const own = extra === undefined ? [] : await extra(caller);
  for (const recipe of own) assertSection(recipe);
  return [
    ...recipes.map((recipe) => ({ recipe, source: 'app' as const })),
    ...own
      .filter((recipe) => !taken.has(uriOf(recipe)))
      .map((recipe) => ({ recipe, source: 'caller' as const })),
  ].filter((entry) => recipeVisible(entry.recipe, target, caller));
}

export function recipesTool(
  recipes: readonly McpRecipe[],
  target: () => RecipeTarget,
  extra?: ExtraRecipes,
  options: DocsToolOptions = {},
): AnyMcpTool {
  return {
    name: DOCS_TOOL,
    description:
      options.description ??
      'How-to recipes for this server. docs({}) lists the ones you can follow; docs({ q }) finds one by words and reads it; docs({ name }) or docs({ uri }) reads one: which tools to call, in order, with example arguments.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description:
            'A recipe name: bare in the recipes section, <section>/<name> in any other. The uri docs({}) lists always works.',
        },
        uri: {
          type: 'string',
          description: 'A docs://<section>/<name> URI exactly as docs({}) or an error gives it.',
        },
        // A miss quotes `q` back and ranks every recipe against it: a megabyte of it is refused.
        q: {
          type: 'string',
          maxLength: MAX_QUERY_LENGTH,
          description: 'Words describing the task.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    destructive: false,
    async handle(args, caller: McpCaller): Promise<McpToolResult> {
      const visible = await recipesFor(recipes, extra, target(), caller);
      const call: DocsCall = (name) => target().docsCall(caller, name);
      const named =
        typeof args['name'] === 'string'
          ? args['name']
          : typeof args['uri'] === 'string'
            ? args['uri']
            : undefined;
      if (named !== undefined) {
        // No name holds a `#` (`NAME`), so what follows one is the heading an error's link names.
        const hash = named.indexOf('#');
        const doc = hash === -1 ? named : named.slice(0, hash);
        const uri = uriOfKey(doc);
        const found = visible.find((entry) => uriOf(entry.recipe) === uri);
        if (found === undefined) {
          if (options.miss !== 'closest') throw notFound(doc, call());
          return text(missed(visible, doc, typeof args['name'] === 'string', call()));
        }
        const anchor = hash === -1 ? '' : named.slice(hash + 1);
        return text(
          anchor === '' ? renderRecipe(found.recipe) : readPart(found, anchor, options, call),
        );
      }
      if (typeof args['q'] === 'string' && args['q'].trim() !== '') {
        return text(answerQuery(visible, args['q'], call));
      }
      if (options.index === 'map') return text(renderMap(visible));
      return text(JSON.stringify({ recipes: visible.map(row) }));
    },
  };
}

const row = (entry: SourcedRecipe) => ({
  name: entry.recipe.name,
  title: entry.recipe.title,
  description: entry.recipe.description,
  uri: uriOf(entry.recipe),
  source: entry.source,
  ...(entry.source === 'caller' && entry.recipe.label !== undefined
    ? { label: entry.recipe.label }
    : {}),
});

/** A line-per-entry answer: a title's own line breaks would split its entry. */
const oneLine = (title: string): string =>
  title.replace(/[\s\u0085]+/g, (space) =>
    /[\r\n\v\f\u0085\u2028\u2029]/.test(space) ? ' ' : space,
  );

/** A caller's own recipe is marked `(yours)`, or by the label its source gave it. */
const yours = (entry: SourcedRecipe | undefined): string =>
  entry?.source === 'caller' ? ` (${oneLine(entry.recipe.label ?? 'yours')})` : '';

/** Sections in first-seen order, each its `<uri>  <title>` lines: no tables, no nesting. */
function renderMap(visible: readonly SourcedRecipe[]): string {
  if (visible.length === 0) return 'No recipes are available to this caller.\n';
  const sections = new Map<string, string[]>();
  for (const entry of visible) {
    const lines = sections.get(sectionOf(entry.recipe)) ?? [];
    lines.push(`${uriOf(entry.recipe)}  ${oneLine(entry.recipe.title)}${yours(entry)}`);
    sections.set(sectionOf(entry.recipe), lines);
  }
  return `${[...sections].map(([section, lines]) => `# ${section}\n${lines.join('\n')}`).join('\n\n')}\n`;
}

/** The `docs` call this caller sends to read recipe `name`, or with none to list them all. */
type DocsCall = (name?: string) => string;

/**
 * One heading of a doc. A caller's own doc is answered whole: its text may be marked as a whole, as
 * untrusted, and a part cut out of it would have lost the mark.
 */
function readPart(
  { recipe, source }: SourcedRecipe,
  anchor: string,
  options: DocsToolOptions,
  call: DocsCall,
): string {
  const body = renderRecipe(recipe);
  if (source === 'caller') return body;
  const parts = partsOf(body);
  const part = partAt(parts, anchor);
  if (part !== undefined) return part.text;
  const near = nearestPart(parts, anchor);
  const whole = call(recipeKey(recipe));
  if (options.miss === 'closest') {
    const closest =
      near === undefined ? '' : ` Closest:\n- ${uriOf(recipe)}#${near.anchor}  ${near.heading}`;
    return `No such heading in ${uriOf(recipe)}.${closest}\nThe whole of it: ${whole}\n`;
  }
  const fix =
    near === undefined
      ? `${whole}   # the whole of it, every heading`
      : `${call(`${recipeKey(recipe)}#${near.anchor}`)}   # the closest heading; the whole of it is ${whole}`;
  throw new UltimateError({
    code: 'X_MCP_TOOL_UNKNOWN',
    cause: `no such heading in ${uriOf(recipe)}`,
    fix,
    callerFix: fix,
  });
}

/** The heading an error code has in one of the app's docs: an agent searches for what it was told. */
function codeAnswer(
  visible: readonly SourcedRecipe[],
  q: string,
  call: DocsCall,
): string | undefined {
  const code = q.trim();
  if (!FRAMEWORK_CODE.test(code.toUpperCase())) return undefined;
  for (const { recipe, source } of visible) {
    if (source === 'caller') continue;
    const part = partAt(partsOf(renderRecipe(recipe)), code);
    if (part === undefined) continue;
    const from = `From ${uriOf(recipe)}\n`;
    // Read once: a part's text is cut out of its doc each time it is asked for.
    const whole = part.text;
    if (whole.length <= MAX_INLINE_CHARS) return `${whole}\n---\n${from}`;
    const line = whole.lastIndexOf('\n', MAX_PARTS_CHARS);
    const begun = whole.slice(0, line > 0 ? line : MAX_PARTS_CHARS);
    const all = call(`${recipeKey(recipe)}#${part.anchor}`);
    return `${begun}\n---\nThe first ${String(begun.length)} of ${String(whole.length)} characters. The whole heading: ${all}\n${from}`;
  }
  return undefined;
}

/** A match too long for an answer: what of it holds the words, and the calls that read the rest. */
function excerpt({ recipe, source }: SourcedRecipe, q: string, call: DocsCall): string {
  const key = recipeKey(recipe);
  const whole = `the whole of it: ${call(key)}`;
  const long = `${uriOf(recipe)} is too long to show whole, ${String(renderRecipe(recipe).length)} characters.`;
  const parts = source === 'caller' ? [] : partsOf(renderRecipe(recipe));
  if (parts.length === 0) return `${long}\nRead ${whole}\n`;
  const { shown, named } = matchingParts(parts, q);
  return [
    shown.length === 0 ? `${long}\n` : `${long} What matches in it:\n`,
    ...shown.map((part) => part.own),
    '---',
    ...(named.length === 0
      ? []
      : [
          'More in it:',
          ...named.map((part) => `- ${call(`${key}#${part.anchor}`)} — ${part.heading}`),
        ]),
    `One heading of it: ${call(`${key}#<heading>`)}, ${whole}\n`,
  ].join('\n');
}

/** The best match inlined, with the runners-up named; a miss names the nearest instead. */
function answerQuery(visible: readonly SourcedRecipe[], q: string, call: DocsCall): string {
  const ofCode = codeAnswer(visible, q, call);
  if (ofCode !== undefined) return ofCode;
  const sources = new Map(visible.map((entry) => [uriOf(entry.recipe), entry]));
  const { matches, nearest } = rankRecipes(
    visible.map((entry) => entry.recipe),
    q,
  );
  const line = (recipe: McpRecipe) =>
    `- ${call(recipeKey(recipe))} — ${oneLine(recipe.title)}${yours(sources.get(uriOf(recipe)))}`;
  const [best, ...rest] = matches;
  if (best !== undefined) {
    const related = rest.slice(0, 4);
    const body = renderRecipe(best);
    const entry = sources.get(uriOf(best)) ?? { recipe: best, source: 'caller' };
    const shown = body.length > MAX_INLINE_CHARS ? excerpt(entry, q, call) : body;
    return related.length === 0
      ? shown
      : `${shown}\n---\nAlso matching:\n${related.map(line).join('\n')}\n`;
  }
  if (nearest.length === 0) return 'No recipes are available to this caller.\n';
  return `No recipe matches ${JSON.stringify(q)}. Nearest:\n${nearest.map(line).join('\n')}\n`;
}

const text = (body: string): McpToolResult => ({ content: [{ type: 'text', text: body }] });

/** One answer for hidden and unknown, so a name cannot be probed into existence. */
function notFound(name: string, listing: string): UltimateError {
  const fix = `${listing}   # lists the recipes this caller can follow`;
  return new UltimateError({
    code: 'X_MCP_TOOL_UNKNOWN',
    cause: `no recipe named ${renderCauseValue(name)} for this caller`,
    fix,
    callerFix: fix,
  });
}

/**
 * `miss: 'closest'`: a miss is an answer, not an error — the closest URIs this caller can read, then the full list.
 * Ranked over the visible recipes only, so hidden and unknown are one answer and nothing is probed.
 */
function missed(
  visible: readonly SourcedRecipe[],
  asked: string,
  byName: boolean,
  listing: string,
): string {
  const head = byName ? `No doc named ${JSON.stringify(asked)}.` : 'No doc at that URI.';
  const { matches, nearest } = rankRecipes(
    visible.map((entry) => entry.recipe),
    asked.replace(/^docs:\/\//, ''),
  );
  const closest = (matches.length > 0 ? matches : nearest).slice(0, CLOSEST);
  if (closest.length === 0) return `${head}\nFull list: ${listing}\n`;
  const lines = closest.map(
    (recipe) => `- ${uriOf(recipe)}  ${oneLine(recipe.title)}${yours(sourced(visible, recipe))}`,
  );
  return `${head} Closest:\n${lines.join('\n')}\nFull list: ${listing}\n`;
}

const sourced = (visible: readonly SourcedRecipe[], recipe: McpRecipe): SourcedRecipe | undefined =>
  visible.find((entry) => entry.recipe === recipe);
