// The locale a URL names. A leading `/<locale>/` segment is split off BEFORE the route table is
// matched — so `/en/precios` is the `/precios` route in English and `/fr/x` is still a 404 — and
// it is authoritative over query, cookie, user and header. Which locales route, and how a path is
// spelled in one, are `@ultimat3/i18n`'s; this file only applies them to a request.

import { localeSegment } from '@ultimat3/core';
import { type LocaleSources, localeConfig, resolveLocale, splitLocalePrefix } from '@ultimat3/i18n';
import { stripBasePath } from './config';
import type { RequestContext } from './context';
import { selfOrigin } from './csrf';
import { acceptsHtml } from './html-render';
import { navigationPurpose } from './navigation';
import { isFormBody } from './request';
import { normalizePath } from './route-path';

/** Methods whose redirect may change nothing but the URL. Anything else is a 308, never a 301. */
const SAFE_METHODS = new Set(['GET', 'HEAD']);

/**
 * The pathname the router should match, or the redirect that answers the request instead.
 *
 * A prefix naming the DEFAULT locale is a duplicate URL (`/es-co/precios` is `/precios`), so it is
 * answered with a permanent redirect to the unprefixed path rather than served twice. A prefix
 * naming another routed locale is stripped and recorded on `ctx.pathLocale` — and on `ctx.locale`
 * at once, so a 404 for `/en/nothing` renders its error page in the language the URL asked for.
 */
export function routeLocalePrefix(
  pathname: string,
  ctx: RequestContext,
  basePath: string,
): string | Response {
  const prefix = splitLocalePrefix(pathname);
  if (prefix === undefined) return pathname;
  if (prefix.isDefault) {
    const mount = basePath === '/' || basePath === '' ? '' : basePath.replace(/\/$/, '');
    // Normalised exactly as the router would match it. The remainder is caller-written, and
    // `//host/x` in a `Location` is a scheme-relative URL: a permanent, cacheable redirect off
    // the site, answered before auth. One leading slash, no empty segment.
    const location = `${mount}${normalizePath(prefix.path)}${ctx.url.search}`;
    // PERMANENT, and so not `redirect()`, whose statuses are an application's (it refuses 301 on
    // purpose: a cached permanent redirect cannot be taken back). This one is the framework's URL
    // scheme, and it IS permanent — the default locale is never prefixed, in any release.
    return new Response(null, {
      status: SAFE_METHODS.has(ctx.method) ? 301 : 308,
      headers: { location },
    });
  }
  ctx.pathLocale = prefix.locale;
  ctx.locale = prefix.locale;
  return prefix.path;
}

/** A matched request's address, in the one spelling every pathname the router treats alike shares. */
export interface RequestAddress {
  /**
   * The locale prefix the URL named, then the path the table matched — NO base path. What a store
   * keys on: `@ultimat3/i18n`'s `unlocalizedPath` reads the route's own path straight back out of
   * it, which it cannot do through a mount.
   */
  readonly path: string;
  /** `path` under the mount: the pathname the request's URL carries, respelled. */
  readonly pathname: string;
}

/**
 * Where a matched request IS, from what the `context` stage recorded when it matched
 * (`ctx.routePath`, `ctx.pathLocale`) — `undefined` before that. `/blog//a/`, `/blog/%61` and
 * `/blog/a` are one address: it is what a shared document is keyed by and rendered AT, so a page
 * that builds its `canonical` from the URL it was handed is never given whichever spelling
 * happened to arrive first. Nothing is redirected; the request is answered where it was asked.
 */
export function requestAddress(ctx: RequestContext): RequestAddress | undefined {
  if (ctx.routePath === undefined) return undefined;
  const { basePath } = ctx.config;
  const mount = basePath === '/' || basePath === '' ? '' : basePath.replace(/\/$/, '');
  // The prefix PUT BACK, exactly as it was split off — never `localizedPath`, which re-spells a
  // path already carrying a locale segment: `/en/en/x` (the `/:lang/x` route, in English) is not
  // `/en/x`. A locale's root is the directory, `/en/`, as `localizedPath` and the export spell it.
  const prefix = ctx.pathLocale === undefined ? '' : `/${localeSegment(ctx.pathLocale)}`;
  const path = prefix !== '' && ctx.routePath === '/' ? `${prefix}/` : `${prefix}${ctx.routePath}`;
  return { path, pathname: path === '/' && mount !== '' ? mount : `${mount}${path}` };
}

/**
 * The request's locale. The path first, always; then a route that takes its locale from the path
 * alone gets the DEFAULT for an unprefixed URL — no negotiation, because the document a CDN serves
 * for `/` is one file and cannot vary by header (the bug this rule closes: a `site/` page answered
 * in English to an English browser from the process, and in Spanish from the export). Every other
 * route keeps `resolveLocale`'s own order.
 */
export function requestLocale(ctx: RequestContext, sources: LocaleSources): string {
  if (ctx.pathLocale !== undefined) return ctx.pathLocale;
  if (ctx.route?.meta.localeSource === 'path') return localeConfig().fallback;
  return resolveLocale(sources).locale;
}

/** Whether this response's locale is a function of its URL alone. */
export const localeFromPath = (ctx: RequestContext): boolean =>
  ctx.pathLocale !== undefined || ctx.route?.meta.localeSource === 'path';

/** Older browsers omit Fetch Metadata, but the application router always identifies itself. */
export function postedByOwnForm(request: Request): boolean {
  if (request.method !== 'POST' || navigationPurpose(request) !== null) return false;
  const mode = request.headers.get('sec-fetch-mode');
  const site = request.headers.get('sec-fetch-site');
  if (mode !== null && mode !== 'navigate') return false;
  if (site !== null && site !== 'same-origin') return false;
  return isFormBody(request) && acceptsHtml(request);
}

/** A native form's interstitial language only. Without a hint, keep ordinary request preferences. */
export function formInterstitialLocale(request: Request, ctx: RequestContext): string | undefined {
  const { basePath } = ctx.config;
  // Some refusals run before the context stage recorded the request URL's explicit locale.
  const pathLocale =
    ctx.pathLocale ?? splitLocalePrefix(stripBasePath(ctx.url.pathname, basePath))?.locale;
  if (pathLocale !== undefined) return pathLocale;
  if (ctx.route?.meta.localeSource === 'path') return localeConfig().fallback;

  const query = ctx.url.searchParams.get('locale');
  if (query !== null) {
    const resolved = resolveLocale({ query });
    if (resolved.source === 'query') return resolved.locale;
  }

  const referer = request.headers.get('referer');
  // Referer excludes fragments and userinfo, even when those components are empty.
  if (
    referer === null ||
    referer.includes('#') ||
    !/^https?:\/\/[^/\\?@]+(?:[/\\?]|$)/i.test(referer)
  ) {
    return undefined;
  }
  const from = URL.parse(referer);
  if (from === null || from.origin !== selfOrigin(ctx.url, ctx.https)) return undefined;
  return splitLocalePrefix(stripBasePath(from.pathname, basePath))?.locale;
}

/**
 * Whether `Accept-Language` can decide this response's locale — the one condition under which
 * `Vary: accept-language` is true. Not when the URL names the locale (above), and not when the app's
 * locale order leaves the header out (`configureLocales({ order: ['query', 'cookie', 'user'] })`):
 * every renderer adds the dimension by default, and a CDN keying on a header nothing reads stores
 * one copy of the page per browser language for nothing.
 */
export const acceptLanguageConsulted = (ctx: RequestContext): boolean =>
  !localeFromPath(ctx) && localeConfig().order.includes('header');

/** Removes one dimension from `Vary`, case-insensitively, deleting the header when none is left. */
export const dropVary = (response: Response, name: string): Response => {
  const existing = response.headers.get('vary');
  if (existing === null) return response;
  const kept = existing
    .split(/,\s*/)
    .filter((value) => value !== '' && value.toLowerCase() !== name.toLowerCase());
  if (kept.length === 0) response.headers.delete('vary');
  else response.headers.set('vary', kept.join(', '));
  return response;
};
