/**
 * The four render modes as a table of invariants, checked at registration.
 * Each mode has properties the framework can rely on; a config that contradicts one is
 * rejected with `X_ROUTE_MODE_INVALID` and the exact edit that fixes it. A mode whose
 * invariant is only documented is a mode that silently degrades in production.
 */

import type { HydrateStrategy, RenderMode } from '@ultimat3/core';
import { HYDRATE_STRATEGIES, RENDER_MODES, renderCauseValue } from '@ultimat3/core';
import { parseTtlMs } from './duration';
import { RouteModeInvalidError } from './errors';
import { assertRevalidateShape } from './revalidate-shape';
import type { RouteConfig } from './route';
import type { RouteSurface, Surface } from './surfaces';
import { SURFACE_SPECS, surfaceAllows } from './surfaces';

/**
 * Everything about a route except the two keys carrying its data generic. Mode invariants never
 * read metadata and never load anything, and omitting both keeps these checks free of `TData`.
 *
 * Not a convenience — a requirement. Both are function-typed *properties*, so they are checked
 * contravariantly: keeping either here makes `RouteConfig<TData>` unassignable to `RouteShape`
 * for every `TData` other than the default, and `assertModeShape(config)` stops compiling inside
 * `defineRoute` itself. Same variance trap that `Invariant.holds` hit in `@ultimat3/entity`.
 */
export type RouteShape = Omit<RouteConfig, 'meta' | 'load'>;

export interface ModeSpec {
  readonly mode: RenderMode;
  /** May the render function observe the request (actor, headers, cookies, geo)? */
  readonly perRequestState: boolean;
  /** May the route be built ahead of time via `prerender()`? */
  readonly prerenderable: boolean;
  /** Does the mode need a revalidation trigger (tags or TTL)? */
  readonly needsRevalidate: boolean;
  readonly description: string;
}

/** Keyed with an explicit type argument for the reason `MODE_STRATEGY` in `@ultimat3/pwa`
 * gives: a `const X: Record<…> = Object.freeze({…})` accepts an extra key in silence. */
export const MODE_SPECS = Object.freeze<Record<RenderMode, ModeSpec>>({
  static: {
    mode: 'static',
    perRequestState: false,
    prerenderable: true,
    needsRevalidate: false,
    description: 'built once, served as a file',
  },
  isr: {
    mode: 'isr',
    perRequestState: false,
    prerenderable: true,
    needsRevalidate: true,
    description: 'static + background regen on tag/TTL',
  },
  ssr: {
    mode: 'ssr',
    perRequestState: true,
    prerenderable: false,
    needsRevalidate: false,
    description: 'per-request full render',
  },
  stream: {
    mode: 'stream',
    perRequestState: true,
    prerenderable: false,
    needsRevalidate: false,
    description: 'static shell flushed instantly, holes streamed',
  },
});

/** Mode-local checks that need nothing but the config. Called by `defineRoute`. */
export function assertModeShape(config: RouteShape): void {
  // Widened on purpose: JS callers reach `defineRoute` with unvalidated strings — and an object
  // lookup walks the prototype chain, so `render: 'constructor'` used to find a `ModeSpec` that
  // does not exist and hand back a frozen descriptor for a mode nothing implements.
  const spec: ModeSpec | undefined = Object.hasOwn(MODE_SPECS, config.render)
    ? MODE_SPECS[config.render]
    : undefined;
  if (spec === undefined) {
    throw new RouteModeInvalidError(
      `render: ${renderCauseValue(config.render)} is not a render mode`,
      `render: 'ssr'   // one of ${RENDER_MODES.join(' | ')}`,
    );
  }

  if (!HYDRATE_STRATEGIES.includes(config.hydrate)) {
    throw new RouteModeInvalidError(
      `hydrate: ${renderCauseValue(config.hydrate)} is not a hydration strategy`,
      `hydrate: 'never'   // one of ${HYDRATE_STRATEGIES.join(' | ')}`,
    );
  }

  // static: no per-request state. `policy` needs an actor and `revalidate` needs a
  // request to regenerate on — both mean the page is not a file on disk.
  if (config.render === 'static' && config.policy !== undefined) {
    throw new RouteModeInvalidError(
      "render: 'static' cannot read per-request state, but a `policy` was declared " +
        `(${config.policy.permission} needs an actor)`,
      "render: 'ssr'   // per-request and gated — or drop the policy",
    );
  }
  if (config.render === 'static' && config.revalidate !== undefined) {
    throw new RouteModeInvalidError(
      "render: 'static' is built once and never regenerates, but `revalidate` was declared",
      "render: 'isr'   // keeps the revalidate trigger",
    );
  }

  // isr: a CACHED document, so it may not be gated. The symmetry with `static` above is the
  // point — both are rendered as NOBODY (`@ultimat3/http`'s `withAnonymousRequest`: no actor, no
  // cookie, no `Authorization`), so `load` cannot put one visitor's answer in a stored page, and a
  // policy would have no one to ask about. Keying the cache on more is a trap, not a fix: the key
  // would have to enumerate everything a policy and a `load` can read. Per-visitor means `ssr`.
  if (config.render === 'isr' && config.policy !== undefined) {
    throw new RouteModeInvalidError(
      "render: 'isr' caches one document per URL and cannot be gated, but a `policy` was " +
        `declared (${config.policy.permission} varies the answer per actor)`,
      "render: 'ssr'   // per-request and gated — or drop the policy",
    );
  }

  // isr: needs a trigger, otherwise it is `static` wearing a costume.
  if (config.render === 'isr' && !hasRevalidateTrigger(config)) {
    throw new RouteModeInvalidError(
      "render: 'isr' requires a regeneration trigger, but revalidate has neither tags nor ttl",
      "revalidate: { tags: [tag.post] }   // or revalidate: { ttl: '5m' }",
    );
  }
  if (config.render === 'isr' && config.revalidate !== undefined) {
    assertRevalidateShape(config.revalidate);
  }

  // cache: the `ssr` mode's key alone. `static` and `isr` are content-hashed / TTL'd documents
  // whose headers ARE the mode, and a `stream` is always `private, no-store` — a declaration on
  // any of them would be read by nothing.
  if (config.cache !== undefined && config.render !== 'ssr') {
    throw new RouteModeInvalidError(
      `render: '${config.render}' decides its own cache headers, but \`cache\` was declared`,
      "render: 'ssr'   // to declare the cache — or remove cache",
    );
  }
  // A gated page is one actor's document. A shared-cache offer on it is the tenant-leak class
  // `ssrHeaders` exists to rule out, so a guard can narrow the cache and never widen it.
  const mode =
    config.cache === undefined || config.cache === 'no-store' ? 'no-store' : config.cache.mode;
  if (config.policy !== undefined && (mode === 'public' || mode === 'immutable')) {
    throw new RouteModeInvalidError(
      `a route gated by ${config.policy.permission} declares cache mode '${mode}', which offers ` +
        "one actor's document to a shared cache",
      "cache: 'no-store'   // or { mode: 'private', … } — or drop the policy",
    );
  }

  // ssr: cannot be prerendered — the whole point is that it runs per request.
  if (config.render === 'ssr' && config.prerender !== undefined) {
    throw new RouteModeInvalidError(
      "render: 'ssr' renders per request and cannot be prerendered, but `prerender` was declared",
      "render: 'isr'   // to prerender and regenerate — or remove prerender",
    );
  }
}

function hasRevalidateTrigger(config: RouteShape): boolean {
  const revalidate = config.revalidate;
  if (revalidate === undefined) return false;
  const hasTags = revalidate.tags !== undefined && revalidate.tags.length > 0;
  // `parseTtlMs`, never "a non-empty string": the ISR clock is the one that has to read this value,
  // and `ttl: '5 minutes'` passed here and parsed to `null` there — a page generated once and
  // served for the life of the process, which is the exact costume this check refuses below.
  const hasTtl = parseTtlMs(revalidate.ttl) !== null;
  return hasTags || hasTtl;
}

export interface ModeCheckContext {
  readonly file: string;
  readonly path: string;
  readonly surface: RouteSurface;
}

/** Checks that need the surrounding module and surface. Called by `registerRoute`. */
export function assertModeInvariants(config: RouteShape, ctx: ModeCheckContext): void {
  if (!surfaceAllows(ctx.surface, config.render)) {
    const allowed = SURFACE_SPECS[ctx.surface].allowedModes.join(' | ');
    throw new RouteModeInvalidError(
      `${ctx.file} is in ${ctx.surface}/ and declares render: '${config.render}', ` +
        `which ${ctx.surface}/ does not allow`,
      `render: '${SURFACE_SPECS[ctx.surface].allowedModes[0] ?? 'static'}'   // in ${ctx.file}: one of ${allowed}`,
    );
  }

  // `js` is the one budget anything measures. `lcp`, `css`, `cls` and `tbt` were each accepted,
  // stored and compared by nothing that had a measurement — a false green — so a key the type no
  // longer declares, arriving by a cast or from plain JS, is refused rather than carried.
  for (const key of Object.keys(config.budget)) {
    if (key === 'js' || key === 'params' || key === 'query') continue;
    throw new RouteModeInvalidError(
      `${ctx.file} declares budget.${key}, which nothing in the framework measures — only budget.js is weighed (x verify's budgets step). In ${ctx.file}, delete ${key}: the whole budget is the js key`,
      "budget: { js: '10kb' }",
    );
  }
  assertBudgetParams(config, ctx);
  assertBudgetQuery(config, ctx);

  // `budget` is always on the descriptor; `budget.js` is the field that stays optional,
  // and its absence is the failure — site/ is 0kb until a route says otherwise, in bytes.
  if (ctx.surface === 'site' && config.hydrate !== 'never' && config.budget.js === undefined) {
    throw new RouteModeInvalidError(
      `${ctx.file} is in site/ (0kb JS baseline) and opts into hydrate: '${config.hydrate}' ` +
        'without a JS budget',
      `budget: { js: '10kb' }   // in ${ctx.file} — hydration on site/ is explicit and budgeted`,
    );
  }

  const prerenderable =
    Object.hasOwn(MODE_SPECS, config.render) && MODE_SPECS[config.render].prerenderable;
  if (config.prerender !== undefined && !prerenderable) {
    throw new RouteModeInvalidError(
      `${ctx.file} declares prerender with render: '${config.render}', which is not prerenderable`,
      `render: 'static'   // or 'isr', in ${ctx.file} — or remove prerender`,
    );
  }
}

/** The param names a path declares: `/posts/:id/*rest` is `id` and `rest`. */
const paramsOfPath = (path: string): readonly string[] =>
  path
    .split('/')
    .filter((segment) => segment.startsWith(':') || segment.startsWith('*'))
    .map((segment) => segment.slice(1));

/**
 * `budget.params` is the one value the build weighs a route at, so it must be a complete answer
 * for the path (every param, as a string, no stranger) and the only one (`prerender` already says
 * where a route is rendered at; two lists is two answers).
 */
function assertBudgetParams(config: RouteShape, ctx: ModeCheckContext): void {
  const given: unknown = config.budget.params;
  if (given === undefined) return;
  const names = paramsOfPath(ctx.path);
  // The fix keeps the ceiling the route declared: only `params` is the edit.
  const js = config.budget.js ?? '…';
  const example = names.map((name) => `${name}: 'a-real-${name}'`).join(', ');
  const fix = `budget: { js: '${js}', params: { ${example} } }   // in ${ctx.file}: one string per param of ${ctx.path}`;
  if (names.length === 0) {
    throw new RouteModeInvalidError(
      `${ctx.file} declares budget.params, but ${ctx.path} has no path params to give a value to`,
      `budget: { js: '${js}' }   // in ${ctx.file}: delete params, keep js`,
    );
  }
  const record = typeof given === 'object' && given !== null && !Array.isArray(given);
  const entries = record ? Object.entries(given) : [];
  const complete =
    record &&
    entries.length === names.length &&
    entries.every(
      ([name, value]) => names.includes(name) && typeof value === 'string' && value !== '',
    );
  if (!complete) {
    throw new RouteModeInvalidError(
      `${ctx.file} declares budget.params that is not exactly one non-empty string for each of ${ctx.path}'s params (${names.join(', ')})`,
      fix,
    );
  }
  if (config.prerender !== undefined) {
    throw new RouteModeInvalidError(
      `${ctx.file} declares both prerender and budget.params: prerender already lists the paths the build renders, and the build weighs those`,
      `budget: { js: '${js}' }   // in ${ctx.file}: delete params and keep prerender — or delete prerender and keep params`,
    );
  }
}

/**
 * `budget.query` is what a weighing asks with, so it must be a query this route's `load` is given:
 * a `static` page is one file whatever follows the `?`, and an `isr` page sees only what
 * `revalidate.query` lists. Anything else would weigh a page no visitor is served.
 */
function assertBudgetQuery(config: RouteShape, ctx: ModeCheckContext): void {
  const given: unknown = config.budget.query;
  if (given === undefined) return;
  const js = config.budget.js ?? '…';
  const drop = `budget: { js: '${js}' }   // in ${ctx.file}: delete query, keep js`;
  const entries =
    typeof given === 'object' && given !== null && !Array.isArray(given)
      ? Object.entries(given)
      : [];
  if (entries.length === 0 || entries.some(([, value]) => typeof value !== 'string')) {
    throw new RouteModeInvalidError(
      `${ctx.file} declares budget.query that is not one string for each parameter the build should ask with`,
      `budget: { js: '${js}', query: { <name>: '<value>' } }   // in ${ctx.file}`,
    );
  }
  if (config.render === 'static') {
    throw new RouteModeInvalidError(
      `${ctx.file} declares budget.query with render: 'static', whose one file is served whatever the query`,
      drop,
    );
  }
  if (config.render !== 'isr') return;
  const seen = config.revalidate?.query ?? [];
  const unseen = entries.map(([name]) => name).filter((name) => !seen.includes(name));
  if (unseen.length === 0) return;
  throw new RouteModeInvalidError(
    `${ctx.file} declares budget.query ${unseen.join(', ')}, which revalidate.query does not list: an isr page is never given it`,
    `revalidate: { query: [${[...seen, ...unseen].map((name) => `'${name}'`).join(', ')}] }   // in ${ctx.file}, beside its ttl or tags — or delete it from budget.query`,
  );
}

/** Default hydration timing per surface — `site/` ships nothing unless asked. */
export function defaultHydrate(surface: Surface): HydrateStrategy {
  return surface === 'site' ? 'never' : 'idle';
}

/**
 * What an island route may spend ABOVE its surface's baseline when it declares no `budget.js` —
 * the island chunk plus the hydration runtime, which is what `routeJsBytes` adds to the baseline.
 *
 * **20kb, and it is calibrated on a Solid island** (`As of 2026-08-21`). It was 4096, justified in
 * this comment as "twice what the reference app's real island costs (875 B of chunk plus a 1,019 B
 * runtime)" — and that island, `contact-sales.island.tsx`, imports no `solid-js` at all. Calibrating
 * a JSX budget on the one island shape that does not pay the JSX runtime made the default
 * unreachable for every island that does: measured with `buildIslands`, minified, production Solid,
 * `render(() => <p>hello</p>, el)` is **12,588 B** — the floor, before an author writes anything —
 * a signal + a button + reactive text is 13,663 B, and the reference app's real Solid island
 * (`settings.island.tsx`) is 17,797 B. No `budget.js` under 4096 was reachable by any of them, on
 * any surface, because the allowance is measured above the baseline and not against it.
 *
 * The number: 17,797 (the heaviest island this repo actually ships) + 2,449 (`hydrateRuntimeBytes`
 * for one `idle` directive — `defaultHydrate('app')`, and since 2026-09-22 the costlier of the two
 * runtimes an island gets unasked; `DEFAULT_ISLAND_HYDRATE`'s `'interaction'` is 2,356) =
 * **20,246**. That is the worst case an app reaches without writing a number down. 20,480 is the
 * next whole kilobyte above it, leaving 234 B of headroom and still under 2x 20,246, so a route
 * bundling the same island twice is refused. `island-budget.test.ts` asserts all three. `visible` costs 1,605, so an island route
 * that declares it pays less; the default is what the budget has to clear.
 *
 * All three grew by 129 B on 2026-08-21 (from 881 / 615 / 687), when the prelude learned to mark a
 * mount's OUTCOME so `x shot` can tell an island that RAN from one that only started loading, and
 * again on 2026-08-23 — +18 B in the shared prelude (`hush`) for all three, +39 B more on
 * `interaction` — when each runtime learned to TERMINATE the promise chain `boot` starts rather
 * than emit one unhandled rejection per user event. `interaction` alone grew a third time on
 * 2026-08-25 (+184 B, `aim`), when the replay learned that the node it was dispatching at had been
 * detached by the mount it was waiting for. On 2026-09-22 `idle` learned the same replay through a
 * shared `catchUp`, and both learned to aim a keyboard press by the pressed node's path (774 -> 1,744;
 * `interaction` 1,251 -> 1,629), and `idle` became the worst case. The
 * headroom absorbed all four and the conclusion is unchanged, which is the point of stating the
 * arithmetic here rather than the answer alone. As of 2026-11-19 `idle` is 1,943 (+59 B on
 * 2026-10-05, a held island's listeners; +100 B in the shared prelude, `boot` reading the props
 * script inside its own wrapper), and 2,078 since 2026-12-23 (+135 B, the prelude marking what a
 * person edited), and 2,197 since 2026-12-24 (+119 B, a failed chunk request asked again), and 2,449 since
 * 2026-12-25 (asked by itself until the server is back, and the text written in arrows). It is not
 * derived from Solid's own size on purpose — this package may not import or name `solid-js`
 * (`CLAUDE.md`), so a constant tracking the runtime's version would be a dependency in a comment.
 *
 * Still a real ceiling, still real bytes on disk: an island that pulls a design system in
 * (`@ultimat3/ui`'s `<Switch>` measures 36,335 B) or ships an engine twice must write its own
 * number down, which is the whole point. Two defaults keyed on "does the graph reach Solid?" is
 * not an option even setting axiom 1 aside: `registry.ts` reads this at REGISTRATION, before any
 * bundle exists, so the answer is not available where the constant is used.
 */
export const DEFAULT_ISLAND_JS_BYTES = 20_480;

/**
 * The derived ceiling for a route whose hydration came from an island. Relative to the surface
 * baseline, never absolute: `site/` starts at 0kb and `app/` at 14kb, so one number would be
 * either a ceiling `app/` fails on arrival or one `site/` can never reach.
 */
export function defaultIslandBudget(surface: Surface): string {
  const bytes = SURFACE_SPECS[surface].jsBaselineBytes + DEFAULT_ISLAND_JS_BYTES;
  return `${bytes / 1024}kb`;
}
