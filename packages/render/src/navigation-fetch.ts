/**
 * The client router's one request: the headers the server's navigation gate reads, a redirect never
 * followed, the HTTP cache never asked, and the answer read ONCE into an `Answer`.
 *
 * The headers: purpose, the document's `<app>:<surface>`, its principal, its build on a GET.
 * `redirect: 'manual'` so no redirect is followed behind the router's back; `cache: 'no-cache'` so
 * the browser's HTTP cache never answers. The `Answer` is the page's text (a soft visit's streamed
 * page: its shell, and the rest to read), or a non-page's bytes to hand over (a prefetch's are
 * dropped unread).
 */

import {
  CLIENT_BUILD_META,
  CLIENT_NAVIGATION_HEADER,
  CLIENT_NAVIGATION_LOCATION_HEADER,
  CLIENT_NAVIGATION_REFRESH_HEADER,
  CLIENT_NAVIGATION_REFUSED_HEADER,
  CLIENT_NAVIGATION_SCOPE_HEADER,
  CLIENT_NAVIGATION_SURFACE_HEADER,
  CLIENT_SCOPE_META,
} from '@ultimat3/core/page';
import type { NavigationCache } from './navigation-cache';
import { NAVIGATION_META, type ResponseFacts, reusable } from './navigation-rules';
import { type PageRest, readShell } from './navigation-stream';

/** One fetched answer, read once — a prefetch and the click after it share it. */
export interface Answer {
  readonly status: number;
  readonly opaqueRedirect: boolean;
  /** `x-ultimate-location`, resolved against the requested URL. */
  readonly location: string | null;
  /** The submission was refused, whatever page the redirect names (`navigation-draft.ts`). */
  readonly refused: boolean;
  readonly contentType: string;
  readonly build: string | null;
  readonly html: string | null;
  /**
   * A soft visit's page that streams holes: `html` is its shell, and this the rest, read by the
   * router once the shell is on screen. `null` for a page read whole (and every prefetch).
   */
  readonly rest: PageRest | null;
  readonly noStore: boolean;
  /** A non-page answer's bytes, kept to hand over — never for a prefetch. */
  readonly body: Blob | null;
  readonly disposition: string;
}

export const metaOf = (doc: Document, name: string): string | null =>
  doc.querySelector(`meta[name="${name}"]`)?.getAttribute('content') ?? null;

export function fetchDocument(
  win: Window,
  doc: Document,
  url: string,
  purpose: 'soft' | 'refresh' | 'prefetch',
  init: RequestInit = {},
): Promise<Answer> {
  const headers: Record<string, string> = {
    accept: 'text/html,application/xhtml+xml',
    [CLIENT_NAVIGATION_HEADER]: purpose === 'refresh' ? 'soft' : purpose,
    [CLIENT_NAVIGATION_SURFACE_HEADER]: metaOf(doc, NAVIGATION_META) ?? '',
  };
  if (purpose === 'refresh') headers[CLIENT_NAVIGATION_REFRESH_HEADER] = '1';
  const scope = metaOf(doc, CLIENT_SCOPE_META);
  if (scope !== null) headers[CLIENT_NAVIGATION_SCOPE_HEADER] = scope;
  // GET only: a skewed GET is refused before any route runs; a POST is never refused mid-submit.
  const build = metaOf(doc, CLIENT_BUILD_META);
  if ((init.method ?? 'GET') === 'GET' && build !== null) headers[CLIENT_BUILD_META] = build;
  // `no-cache`: the browser's HTTP cache never answers — a `stale-while-revalidate` page would be
  // swapped in stale after a write, a sign-out or a deploy (#693); the router's cache is the only one.
  return win
    .fetch(url, {
      ...init,
      cache: 'no-cache',
      credentials: 'same-origin',
      redirect: 'manual',
      headers,
    })
    .then(async (response) => {
      const contentType = response.headers.get('content-type') ?? '';
      const opaqueRedirect = response.type === 'opaqueredirect';
      // A worker older than the refresh header answers offline with its own page, `200`, whose address
      // is not the one asked for: to a refresh that is what the newer worker says, no answer now.
      const standsIn =
        purpose === 'refresh' && new URL(response.url || url).pathname !== new URL(url).pathname;
      const isHtml = /^\s*text\/html\b/i.test(contentType);
      // A prefetch is read whole: it is held for a click that may never come, and a held stream
      // would keep its request open until its slowest hole closed.
      const page =
        opaqueRedirect || !isHtml
          ? { html: null, rest: null }
          : purpose !== 'prefetch' && response.body !== null
            ? await readShell(response.body)
            : { html: await response.text(), rest: null };
      let body: Blob | null = null;
      if (!opaqueRedirect && !isHtml && response.status !== 204) {
        if (purpose === 'prefetch') await response.body?.cancel();
        else body = await response.blob();
      }
      const location = response.headers.get(CLIENT_NAVIGATION_LOCATION_HEADER);
      return {
        status: standsIn ? 503 : response.status,
        opaqueRedirect,
        location: location === null ? null : new URL(location, url).href,
        refused: response.headers.has(CLIENT_NAVIGATION_REFUSED_HEADER),
        contentType,
        build: response.headers.get(CLIENT_BUILD_META),
        html: page.html,
        rest: page.rest,
        noStore: /\bno-store\b/i.test(response.headers.get('cache-control') ?? ''),
        body,
        disposition: response.headers.get('content-disposition') ?? '',
      };
    });
}

/**
 * A GET's answer: the prefetch held for `url` when it may stand in for the click (`reusable`), else
 * `fetchAgain()`. Taken out of the cache either way — a held answer answers one click.
 */
export function heldOrFetched(
  cache: NavigationCache<Answer>,
  url: string,
  fetchAgain: () => Promise<Answer>,
): Promise<Answer> {
  const held = cache.peek(url);
  cache.delete(url);
  if (held === undefined) return fetchAgain();
  return held.value.then(
    (answer) =>
      reusable({ ...answer, html: answer.html !== null, ageMs: held.ageMs })
        ? answer
        : fetchAgain(),
    fetchAgain,
  );
}

/** What `responseVerdict` reads, off the answer, this document and the next one. */
export function responseFactsOf(
  doc: Document,
  next: Document | null,
  answer: Answer,
  asked: Pick<ResponseFacts, 'method' | 'requested' | 'hops'>,
): ResponseFacts {
  const nextMeta = (name: string): string | null => (next === null ? null : metaOf(next, name));
  return {
    ...asked,
    ...answer,
    surface: metaOf(doc, NAVIGATION_META),
    nextSurface: nextMeta(NAVIGATION_META),
    build: metaOf(doc, CLIENT_BUILD_META),
    nextBuild: answer.build ?? nextMeta(CLIENT_BUILD_META),
    scope: metaOf(doc, CLIENT_SCOPE_META),
    nextScope: nextMeta(CLIENT_SCOPE_META),
  };
}
