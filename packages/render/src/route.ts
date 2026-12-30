/**
 * The `route` primitive. `defineRoute` is the only way to declare a URL's render mode,
 * offline strategy, hydration timing and metadata, and it hands back a descriptor that is
 * already normalized: `meta` always awaits, `budget` is always there.
 *
 * `offline` and `meta` are REQUIRED BY THE TYPE. That is axiom 3 — enforced, not documented —
 * expressed in the type system: a route that forgets its offline strategy or its `<head>` is a
 * compile error, not a checklist item nobody reads.
 *
 * `hydrate` is not on that list, since 1.2.0: it is the one key the framework can work out from
 * the page's own declarations, and requiring a value it already knows is not enforcement, it is a
 * second place to get one thing wrong.
 */

import type { CacheTag } from '@ultimat3/cache';
import { serializeTags } from '@ultimat3/cache';
import type { HydrateStrategy, OfflineStrategy, RenderMode } from '@ultimat3/core';
import { OFFLINE_STRATEGIES, renderCauseValue } from '@ultimat3/core';
import type { CacheHint } from '@ultimat3/http';
import type { Translator } from '@ultimat3/i18n';
import type { RouteMeta } from '@ultimat3/seo';
import {
  RouteLoadInvalidError,
  RouteMetaMissingError,
  RouteNavigationInvalidError,
  RouteOfflineMissingError,
  RoutePostInvalidError,
} from './errors';
import type { IslandSpec } from './island';
import { drainDeclaredIslands } from './island';
import { assertModeShape } from './modes';
import { assertRouteAccess } from './route-guard';
import {
  isModalReserve,
  isRouteNavigation,
  MODAL_RESERVE_MAX_REM,
  MODAL_RESERVE_MIN_REM,
  type ModalReserve,
  ROUTE_NAVIGATION_MODES,
  type RouteNavigationDeclaration,
} from './route-navigation';
import { isErrorStatus, routeStatusOf } from './route-status';
import type { WorkerStrategy } from './route-worker';
import { assertWorkerStrategy } from './route-worker';

/**
 * What a page that declares an island hydrates as when it says nothing. The most conservative of
 * the three that ship JavaScript: nothing runs until the visitor acts, and `interaction` is the
 * only one that also replays the event that woke the island, so the first click is answered rather
 * than swallowed. An island wanting `visible` (an infinite scroll) still says so once — on the
 * route, the same key that overrides this one, never a second declaration on the island itself.
 */
export const DEFAULT_ISLAND_HYDRATE: HydrateStrategy = 'interaction';

export type RouteParams = Readonly<Record<string, string>>;
export type RouteData = Readonly<Record<string, unknown>>;

/**
 * What a tag bust does to a stored `isr` page. `'stale'` keeps the copy and answers it once more
 * while a fresh one renders behind the request; `'purge'` deletes it, on every replica, so the
 * next request renders and waits — for a page that must come DOWN, not merely catch up.
 */
export type InvalidateMode = 'stale' | 'purge';

export const INVALIDATE_MODES: readonly InvalidateMode[] = ['stale', 'purge'];

/** ISR trigger. At least one of `tags` / `ttl` is required by `modes.ts`. */
export interface RevalidateConfig {
  readonly tags?: readonly CacheTag[];
  /** `'5m'`, `'1h'`, `'7d'` or milliseconds. */
  readonly ttl?: string | number;
  /**
   * `'stale'` when omitted. `'purge'` needs `tags` (what it purges by) and a `ttl` (what bounds a
   * replica the purge never reached), and serves nothing stale past that ttl unless `maxStale` says so.
   */
  readonly onInvalidate?: InvalidateMode;
  /**
   * How long PAST its `ttl` a stored page may still be answered stale — `'1h'`, milliseconds, or
   * `0` for never. Older than that, it is rendered again and the request waits. Omitted, there is
   * no bound (a page nobody asked for in a week answers its next visitor once with last week's
   * document) — except under `onInvalidate: 'purge'`, where omitted is `0`.
   */
  readonly maxStale?: string | number;
  /**
   * The query parameters this page varies on. ONLY these are part of the stored page's key and
   * of the `url` / `query` that `load`, `meta` and the page are given; every other parameter is
   * dropped before either, so `?utm_source=…` is the same stored page and no visitor can mint one.
   * OMITTED is `[]`, none: list every parameter the page reads (`x verify` warns on one it can see).
   */
  readonly query?: readonly string[];
}

/**
 * What a route promises to stay under. **One key, and it is MEASURED** — a key here that nothing
 * weighs is a number an author writes and nothing can ever compare against. `type-pins.tsx` makes
 * an unprojected key a build error, and `assertModeInvariants` refuses one that arrives anyway.
 *
 * `css`, `cls` and `tbt` went in 12.0.0 and `lcp` after them: each was accepted, stored and
 * ignored while the gate that exists to enforce budgets reported green, because nothing in the
 * framework observes a paint — the build emits static HTML. Deleted rather than wired for
 * `PwaConfig.installPrompt`'s reason: the measuring half does not exist, and a knob that fails
 * silently in the permissive direction is the framework's most repeated defect.
 */
export interface RouteBudget {
  /**
   * `'40kb'` — measured from the real bundle graph, not the source size. The unit is RAW bytes of
   * minified JS as written to disk, **uncompressed**: what the browser parses and executes, never
   * the gzip or brotli size it transfers. A 350 kB library is 350 kB against this number however
   * well it compresses, which is the point — a budget bounds execution cost, not bandwidth.
   * `As of 2026-09-05`; `packages/cli/src/budgets.ts`'s `measureDocumentJs` is the one reader.
   */
  readonly js?: string;
  /**
   * The values `x build --target static` renders a route with path params at, only to WEIGH it:
   * `budget: { js: '60kb', params: { slug: 'x' } }` on `app/posts/[slug]`. For a route that cannot
   * list `prerender()` paths (`render: 'ssr'`, `'stream'`), which would otherwise never be weighed
   * and so never checked. Rendered in memory as the measurement actor and thrown away; nothing is
   * written, served or listed in a sitemap. One string per param the path names, no more. Refused
   * beside `prerender` (one way to say it) and on a path with no params. Name a row the app's `dev`
   * seeds write (`seedId('<label>')`): the build reads those, and any other id weighs the page's
   * not-found state, which the build says (`X_BUDGET_UNMEASURED`).
   */
  readonly params?: Readonly<Record<string, string>>;
  /**
   * The query every weighing of this route asks with: `budget: { js: '60kb', query: { edit: '1' } }`
   * for an island only `?edit=1` shows. Beside `params`, beside `prerender`, or alone; measurement
   * only, as `params` is. Refused on a `static` route, whose one file is served whatever the query,
   * and for a parameter an `isr` route does not list in `revalidate.query`, which `load` never sees.
   */
  readonly query?: Readonly<Record<string, string>>;
}

/**
 * Structural view of a `@ultimat3/policy` guard. Render only needs to know a route HAS
 * one (the `spa` invariant) — evaluation stays in policy, so there is exactly one authz
 * system and render cannot grow a second door.
 */
export interface RouteGuard {
  readonly permission: string;
}

/**
 * What a loader and a `meta` function are told about the request. `url` is a string because that
 * is what `ld.*` embeds and what `meta` already received before `load` existed.
 *
 * An alias rather than an `interface`, deliberately: absent a `load` this object IS the route's
 * data, and only an alias carries the implicit index signature that makes it a `RouteData`. As an
 * interface the compiler could not see that, so the one place it mattered — `routeDataFor`'s
 * fallback — laundered it through `as unknown as TData` and checked nothing at all.
 */
export type RouteContext = {
  readonly params: RouteParams;
  readonly url: string;
};

/**
 * The route's server-side data, resolved ONCE per render and handed to both `meta` and the page.
 *
 * This is not a ninth concern bolted onto the contract — it completes the one `meta` already
 * declares. `RouteMetaFn<TData>` has always taken a `TData`, and until this existed nothing could
 * ever supply one richer than `{ url, params }`: the page component was passed the same two
 * fields, so a page that fetched its own data could not share it with `meta`. The consequence was
 * silent and severe — a `site/` route's `<title>` and `description` could never reflect its
 * content, on the surface whose entire purpose is SEO, and a page written against `props.data`
 * rendered an empty list with a 200 rather than an error.
 *
 * Sync or async, whichever the page's data needs.
 */
export type RouteLoadFn<TData = RouteData> = (ctx: RouteContext) => TData | Promise<TData>;

/** What the descriptor hands back. One shape, so no consumer branches on a thenable. */
export type RouteLoadAsyncFn<TData = RouteData> = (ctx: RouteContext) => Promise<TData>;

/**
 * What `meta` is given: the loaded data, the request, and the translator.
 *
 * A context rather than the bare data, because a `<title>` needs all three — the data for the
 * content, `url` for the canonical, and `t` because no user-facing string may be hardcoded. It is
 * a strict SUPERSET of what `meta` received before `load` existed (`{ params, url }`), and both
 * keys keep their names, so every route that reads `data.url` or `data.params` keeps working.
 */
export interface RouteMetaContext<TData = RouteData> {
  readonly data: TData;
  readonly params: RouteParams;
  readonly url: string;
  /** The request's own translator. Never a hardcoded string in a `<title>`. */
  readonly t: Translator;
  /**
   * The locale this document renders in: a `/<locale>/` prefix's, the default on an unprefixed
   * `site/` page, the negotiated one elsewhere. What a localized `description` is chosen by.
   */
  readonly locale: string;
  /** This page's own path spelled in `locale` — unprefixed for the default, `/en/…` otherwise. */
  readonly localizedPath: (locale: string) => string;
  /**
   * This page in every routed locale, the default first — what the automatic hreflang cluster is
   * built from. One entry for a single-locale app.
   */
  readonly alternates: readonly RouteAlternate[];
}

/** One page in one locale. */
export interface RouteAlternate {
  readonly locale: string;
  readonly path: string;
}

/** What an author writes. Sync or async, whichever the page's data needs. */
export type RouteMetaFn<TData = RouteData> = (
  ctx: RouteMetaContext<TData>,
) => RouteMeta | Promise<RouteMeta>;

/** What the descriptor hands back. One shape, so no consumer branches on a thenable. */
export type RouteMetaAsyncFn<TData = RouteData> = (
  ctx: RouteMetaContext<TData>,
) => Promise<RouteMeta>;

/**
 * One page `prerender()` answers, with what the page says about itself for the SITEMAP. The build
 * reads `params` alone: every routed locale's document is still rendered.
 */
export interface PrerenderEntry {
  readonly params: RouteParams;
  /**
   * When this page last changed — the sitemap's `<lastmod>` for it. A `Date`, or ISO 8601 with an
   * explicit zone (`row.updatedAt`); a moment in the future is written as now.
   */
  readonly lastmod?: string | Date;
  /**
   * The locales this page is LISTED in: one sitemap `<url>` each, cross-linked with hreflang among
   * themselves only. Omitted: every routed locale. Empty: built, and listed nowhere.
   */
  readonly locales?: readonly string[];
}

/** One item of a `prerender()` answer: a bare string, a params object, or an entry. */
export type PrerenderItem = string | RouteParams | PrerenderEntry;

/** Returns the pages to build at deploy time. Bare strings fill a single dynamic param. */
export type PrerenderFn = () => readonly PrerenderItem[] | Promise<readonly PrerenderItem[]>;

/**
 * The rule that makes the no-`load` fallback true: a route that loads nothing renders
 * `{ params, url }`, so its `meta` may only read what the context itself supplies. Any richer
 * `TData` has to come from a loader, and this intersection is what says so — `nothing` when the
 * context already satisfies `TData`, a required `load` when it does not.
 *
 * Enforced, not documented (axiom 3): a `meta` reading `data.post` off a route that declares no
 * `load` is a compile error here, rather than `undefined` in a `<title>` on the surface whose
 * entire purpose is SEO.
 */
export type LoadRequirement<TData> = RouteContext extends TData
  ? unknown
  : { readonly load: RouteLoadFn<TData> };

/**
 * How an `ssr` response may be cached, when the default is wrong for it. The default is decided
 * by the guard — a gated page is `private, no-store`, an ungated one is offered to a CDN for 30s —
 * and an ungated page can still be personal: a recipient landing addressed by a capability token
 * in its path, a verification page that must never answer a superseded result. `'no-store'` is
 * `private, no-store`; a hint is `@ultimat3/http`'s own `CacheHint`, minus `tags` (a purge
 * targets `isr` documents, and a key nothing reads is a key that lies). `ssr` only — `modes.ts`.
 */
export type RouteCache = 'no-store' | Omit<CacheHint, 'tags'>;

/** The input shape of `defineRoute`. */
export interface RouteDefinition<TData = RouteData> {
  readonly render: RenderMode;
  readonly revalidate?: RevalidateConfig;
  readonly prerender?: PrerenderFn;
  readonly offline: OfflineStrategy;
  /**
   * Optional since 1.2.0, and derived when omitted: a page that declares an island hydrates
   * (`DEFAULT_ISLAND_HYDRATE`), a page that declares none ships nothing (`'never'`). Stating it is
   * still the one override, and still the only way to say `visible` or `idle`.
   *
   * It was required, and the two failures that made it worth deriving were both the framework
   * asking for a value it could already work out: an island on a route still at `'never'` is
   * `X_ISLAND_NOT_HYDRATED`, and a `site/` route off `'never'` with no `budget.js` is refused at
   * registration. Two punishments for one omission the declaration above already answered.
   */
  readonly hydrate?: HydrateStrategy;
  readonly budget?: RouteBudget;
  readonly load?: RouteLoadFn<TData>;
  readonly meta: RouteMetaFn<TData>;
  readonly policy?: RouteGuard;
  readonly cache?: RouteCache;
  /**
   * Answer `POST` to THIS page's URL with the named action — its export name, as registered — with
   * the URL's query merged over the posted fields. What an RFC 8058 one-click unsubscribe needs:
   * the mail client POSTs `List-Unsubscribe=One-Click` to the very URL the footer links, and the
   * action (its policy decides who may; `allow()` for an anonymous token link) does the work.
   * The page itself stays the `GET`, and a form on it can post to its own URL with no JavaScript.
   * Never on `static`: a file on disk has no process to answer a `POST`.
   */
  readonly post?: string;
  /**
   * See `RouteNavigationMode` and `RouteModalPrefetch` (`route-navigation.ts`). Refused on a
   * surface without client navigation, at boot.
   */
  readonly navigation?: RouteNavigationDeclaration;
  /** Loading frame height for a modal route, in rem. */
  readonly modalReserve?: ModalReserve;
  /**
   * Answer this page from the copy the service worker keeps, before the network: see
   * `WorkerStrategy`. Omitted, the copy is for a visitor with no network and nobody else. Refused on
   * a page rendered for one visitor, and beside `offline: 'network-only'`.
   */
  readonly workerStrategy?: WorkerStrategy;
}

/**
 * The frozen descriptor. `kind` lets the registry reject non-route exports.
 *
 * Three fields are narrower here than in the declaration so every consumer reads one shape:
 * `meta` always returns a promise, `budget` is always an object, and `hydrate` is always one of
 * the four strategies — resolved, so nothing downstream repeats the derivation. `budget`'s
 * *fields* stay optional; `budget.js === undefined` still means "no JS budget declared", which is
 * what `registry.ts` fills in for an island route and `modes.ts` fails a hydrating `site/` route on.
 */
export interface RouteConfig<TData = RouteData> extends RouteDefinition<TData> {
  readonly kind: 'route';
  readonly meta: RouteMetaAsyncFn<TData>;
  readonly load?: RouteLoadAsyncFn<TData>;
  readonly hydrate: HydrateStrategy;
  readonly budget: RouteBudget;
  /**
   * The islands this module declared, in declaration order. Never written by an author — drained
   * from `island()`, and the reason `hydrate` and `budget.js` do not have to be. Also what finally
   * populates `RouteEntry.islands`, which `routeJsBytes` has always read and nothing ever filled.
   */
  readonly islands: readonly IslandSpec[];
}

/** What every render mode hands back to `@ultimat3/http`'s `html()` / `stream()`. */
export interface RenderResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | ReadableStream<Uint8Array>;
}

/**
 * Route descriptors carry tags in `@ultimat3/cache`'s wire form (`post`, `post:123`), the
 * same strings every cache tier speaks. Render never invents a key convention of its own.
 * Declaration order is kept — unlike `@ultimat3/cache`'s `tagKeys`, the sorted identity form —
 * so the name says which list this is, and it stays out of the public barrel.
 */
export function routeTagKeys(tags: readonly CacheTag[] | undefined): readonly string[] {
  return tags === undefined ? [] : serializeTags(tags);
}

/**
 * Declare a route. Validates the shape (for JS callers who bypass the types) and the
 * mode-local invariants immediately, so a bad route fails at module evaluation — build
 * time — rather than on the first request in production.
 *
 * `LoadRequirement` is the half the compiler owns: a `meta` reading data the context cannot
 * supply forces a `load`, which is what lets `routeDataFor` hand the context back as the data.
 */
export function defineRoute<TData = RouteData>(
  definition: RouteDefinition<TData> & LoadRequirement<TData>,
): RouteConfig<TData> {
  const def = definition as Partial<RouteDefinition<TData>>;
  assertRouteAccess(def);

  if (def.offline === undefined) {
    throw new RouteOfflineMissingError(
      'defineRoute() called without an `offline` strategy',
      "offline: 'runtime'   // or 'network-only', or 'precache' (every visitor fetches it ahead), in defineRoute",
    );
  }
  if (!OFFLINE_STRATEGIES.includes(def.offline)) {
    throw new RouteOfflineMissingError(
      `offline: ${renderCauseValue(def.offline)} is not a known strategy`,
      `offline: 'runtime'   // one of ${OFFLINE_STRATEGIES.join(' | ')}`,
    );
  }
  if (typeof def.meta !== 'function') {
    throw new RouteMetaMissingError(
      'defineRoute() called without a `meta` function',
      'meta: () => ({ title, description })   // in defineRoute',
    );
  }

  if (def.load !== undefined && typeof def.load !== 'function') {
    throw new RouteLoadInvalidError(
      `load: ${renderCauseValue(def.load)} is not a function`,
      'load: ({ params, url }) => ({ … })   // returns the page data — or remove load',
    );
  }

  if (def.post !== undefined) assertPostBinding(def.post, def.render);
  if (def.navigation !== undefined && !isRouteNavigation(def.navigation)) {
    throw new RouteNavigationInvalidError(
      `navigation: ${renderCauseValue(def.navigation)} is not one of ${ROUTE_NAVIGATION_MODES.join(', ')} or { modal: true, prefetch: 'intent' }`,
    );
  }

  if (
    Object.hasOwn(def, 'modalReserve') &&
    (!isModalReserve(def.modalReserve) ||
      (def.navigation !== 'modal' && typeof def.navigation !== 'object'))
  ) {
    throw new RouteNavigationInvalidError(
      `modalReserve: ${renderCauseValue(def.modalReserve)} requires a modal and a plain length from ${MODAL_RESERVE_MIN_REM}rem to ${MODAL_RESERVE_MAX_REM}rem`,
    );
  }

  const declaredMeta = def.meta;
  const declaredLoad = def.load;
  // Drained unconditionally, even when `hydrate` is stated: the list must not survive into the
  // next route defined in this process, and `RouteEntry.islands` wants it either way.
  const islands = drainDeclaredIslands();
  const config: RouteConfig<TData> = {
    kind: 'route',
    render: def.render as RenderMode,
    offline: def.offline,
    islands,
    // Declared wins, always — including `hydrate: 'never'` on a page that has an island, which is
    // a contradiction an author stated on purpose and `X_ISLAND_NOT_HYDRATED` still refuses.
    hydrate: def.hydrate ?? (islands.length > 0 ? DEFAULT_ISLAND_HYDRATE : 'never'),
    // Wrapped rather than stored: the declaration may be sync, the descriptor never is.
    // A meta that throws synchronously becomes a rejection here, so `await config.meta(d)`
    // is the one way to fail as well as the one way to succeed.
    // And the one place a 4xx/5xx becomes `noindex`: every consumer that renders a `<head>` —
    // `x dev`, the prerenderer, the SEO scan — calls THIS function, so a page whose loader said
    // 404 is never indexed however its `meta` was written. A 200 hands the author's object back
    // untouched, so an app that never sets a status is byte-identical.
    meta: async (metaCtx: RouteMetaContext<TData>) =>
      noindexOnError(await declaredMeta(metaCtx), routeStatusOf(metaCtx.data)),
    // Always an object. `budget.js` is the only reach a consumer needs, so an undeclared
    // budget is `{}` instead of a second undefined-check at every call site.
    budget: def.budget ?? {},
    // Wrapped exactly as `meta` is, and for the same reason: the declaration may be sync, the
    // descriptor never is, so `await config.load(ctx)` is the one way to fail as well as succeed.
    ...(declaredLoad ? { load: async (ctx: RouteContext) => declaredLoad(ctx) } : {}),
    ...(def.revalidate ? { revalidate: def.revalidate } : {}),
    ...(def.prerender ? { prerender: def.prerender } : {}),
    ...(def.policy ? { policy: def.policy } : {}),
    ...(def.cache === undefined ? {} : { cache: def.cache }),
    ...(def.post === undefined ? {} : { post: def.post }),
    ...(def.navigation === undefined ? {} : { navigation: def.navigation }),
    ...(Object.hasOwn(def, 'modalReserve') ? { modalReserve: def.modalReserve } : {}),
    ...(def.workerStrategy === undefined ? {} : { workerStrategy: def.workerStrategy }),
  };

  assertModeShape(config);
  assertWorkerStrategy(config);
  return Object.freeze(config);
}

/** An export name, on a mode a process answers. The action's EXISTENCE is checked at boot. */
function assertPostBinding(post: unknown, render: unknown): void {
  if (typeof post !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(post)) {
    throw new RoutePostInvalidError(
      `post: ${renderCauseValue(post)} is not an action's export name`,
    );
  }
  if (render === 'static') {
    throw new RoutePostInvalidError(
      `post: '${post}' sits on a render: 'static' page, a file on disk with no process to answer a POST`,
    );
  }
}

/** Only `index` is decided here; `follow` and the rest stay the author's. */
function noindexOnError(meta: RouteMeta, status: number): RouteMeta {
  if (!isErrorStatus(status)) return meta;
  return { ...meta, robots: { ...meta.robots, index: false } };
}

export function isRouteConfig(value: unknown): value is RouteConfig {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'route';
}
