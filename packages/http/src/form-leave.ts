// A posted form whose answer leads to ANOTHER origin: a payment page, an identity provider, an
// OAuth client's callback. The baseline `form-action 'self'` covers every redirect that answers a
// form post, so the browser stops that 303, with the action already run and not a word on the page.
// The answer becomes a page of this origin that leads on, which a policy about forms does not reach.

import { compareFingerprint, keyedFingerprint, readCookie, readCookies } from '@ultimat3/core';
import { localeConfig } from '@ultimat3/i18n';
import type { RequestContext } from './context';
import { selfOrigin } from './csrf';
import { leaveOverPage, leavePage } from './leave-page';
import { formInterstitialLocale, postedByOwnForm } from './locale-prefix';
import type { Route } from './router';
import { setCookie } from './set-cookie';

/** The address, under the framework's own namespace, that leads on. */
export const LEAVE_PATH = '/_x/leave';
const ID_PARAM = 'id';
const LANG_PARAM = 'lang';

/**
 * Where the target waits: a cookie per submission, never the address. A stranger can write a link
 * and cannot write this browser's cookie: `__Host-` keeps a sibling subdomain from planting one, and
 * the app's own mark is on what it holds, so the page leads nowhere but where a handler answered. It
 * also keeps the target, which can hold a sign-in's code, out of every access log.
 */
const COOKIE = '__Host-x_leave_';
const MARK = 'http.form-leave';
/**
 * Seconds from the post; a read neither extends nor ends it. Cleared on the first read, a reload while
 * the other service is slow would find nothing, and the person would send the form a second time.
 */
const MAX_AGE = 60;
/** Octets of every such cookie together, beside the action's own flashes in one `Cookie` header. */
const BUDGET = 2048;

/** The redirects a browser follows with a GET. A 307 or 308 would send the form on, body and all. */
const FOLLOWED_BY_GET: ReadonlySet<number> = new Set([301, 302, 303]);
const THIS_MACHINE: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * `to` when a page of ours may lead there: ANOTHER origin, over `https:` — or `http:`, where that is
 * no step down (this page came over it too) or the host is this machine, as a native app's OAuth
 * callback is. A target with no scheme that reads as a host (`//evil.test`) is a path built from a
 * request value, and is never led to. Everything else stays the redirect it was.
 */
function elsewhere(to: string, ctx: Pick<RequestContext, 'url' | 'https'>): URL | undefined {
  if (!URL.canParse(to)) return undefined;
  const target = new URL(to);
  if (target.origin === selfOrigin(ctx.url, ctx.https)) return undefined;
  if (target.protocol === 'https:') return target;
  const open = !ctx.https || THIS_MACHINE.has(target.hostname);
  return target.protocol === 'http:' && open ? target : undefined;
}

/** `<deadline>.<mark>.<target>`: the mark holds the submission's id too, so no value serves another. */
const marked = (id: string, target: string, now: Date): string => {
  const deadline = Math.floor(now.getTime() / 1000) + MAX_AGE;
  return `${deadline}.${keyedFingerprint([id, deadline, target], MARK)}.${target}`;
};

/** The target of submission `id`, or `undefined` for a value this app did not write, or no longer. */
function unmarked(id: string, held: string, now: Date): string | undefined {
  // Nothing we wrote is longer, so a longer one is read no further.
  if (held.length > BUDGET) return undefined;
  const [digits = '', mark = ''] = held.split('.', 2);
  if (!/^\d{1,12}$/.test(digits)) return undefined;
  const target = held.slice(digits.length + mark.length + 2);
  const deadline = Number(digits);
  if (deadline * 1000 <= now.getTime()) return undefined;
  return compareFingerprint(mark, [id, deadline, target], MARK) === 'match' ? target : undefined;
}

const octets = (name: string, value: string): number =>
  name.length + 1 + encodeURIComponent(value).length;

/** Puts the target in this submission's cookie, or answers `false` where one cannot be relied on. */
function kept(id: string, target: URL, request: Request, ctx: RequestContext): boolean {
  const sent = request.headers.get('cookie');
  // A browser that sent none may keep none, and it would stand before a page that leads nowhere.
  if (sent === null) return false;
  // `__Host-` needs `Secure`, which a browser stores over http for this machine alone.
  if (!ctx.https && !THIS_MACHINE.has(ctx.url.hostname)) return false;
  const leaveCookies = readCookies(sent).filter(([name]) => name.startsWith(COOKIE));
  const total = leaveCookies.reduce((sum, [name, value]) => sum + octets(name, value), 0);
  const name = `${COOKIE}${id}`;
  const value = marked(id, target.href, ctx.now());
  if (total + octets(name, value) > BUDGET) return false;
  setCookie(name, value, { maxAge: MAX_AGE });
  return true;
}

/** The app's own address, for a path that starts with `/`. */
const mounted = (basePath: string, path: string): string => `${basePath.replace(/\/$/, '')}${path}`;

/** A negotiated tag can name a document's language without naming a routable URL prefix. */
function isLeaveLocale(locale: string): boolean {
  const { fallback, supported } = localeConfig();
  return locale === fallback || supported.includes(locale);
}

/**
 * The answer to a form of ours that lands on another origin, or `undefined` for every other one:
 * `303` to `LEAVE_PATH`, whose GET leads on, so a reload or the back button never sends the form
 * again. Where the target cannot wait in a cookie the page answers the post itself: the person
 * arrives all the same, and a reload in between asks before it sends the form twice.
 */
export function leadOn(
  request: Request,
  response: Response,
  ctx: RequestContext,
  basePath: string,
): Response | undefined {
  const location = response.headers.get('location');
  if (location === null || !FOLLOWED_BY_GET.has(response.status)) return undefined;
  if (!postedByOwnForm(request)) return undefined;
  const target = elsewhere(location, ctx);
  if (target === undefined) return undefined;
  const id = crypto.randomUUID();
  const locale = formInterstitialLocale(request, ctx);
  // Whatever else the handler answered with goes along: a cookie on its own `Response`, above all.
  const headers = new Headers(response.headers);
  for (const name of ['location', 'content-type', 'content-length']) headers.delete(name);
  if (!kept(id, target, request, ctx)) {
    ctx.locale = locale ?? ctx.locale;
    ctx.headers.set('content-language', ctx.locale);
    return leavePage(target, ctx.locale, headers);
  }
  const params = new URLSearchParams({ [ID_PARAM]: id });
  if (locale !== undefined && isLeaveLocale(locale)) params.set(LANG_PARAM, locale);
  headers.set('cache-control', 'no-store');
  headers.set('location', `${mounted(basePath, LEAVE_PATH)}?${params}`);
  return new Response(null, { status: 303, headers });
}

/** `GET /_x/leave`, answered beside the app's own table: no app route or middleware stands in it. */
export const leaveRoute = (basePath: string): Route => ({
  method: 'GET',
  path: LEAVE_PATH,
  handler: (request, ctx) => {
    const id = ctx.url.searchParams.get(ID_PARAM) ?? '';
    const held = readCookie(request.header('cookie'), `${COOKIE}${id}`) ?? '';
    const to = unmarked(id, held, ctx.now());
    // Judged again, by what holds now.
    const target = to === undefined ? undefined : elsewhere(to, ctx);
    if (target === undefined) return leaveOverPage(ctx.locale, mounted(basePath, '/'));
    // This is not a general locale query: it only applies to an existing submission's page.
    const hint = ctx.url.searchParams.get(LANG_PARAM);
    if (ctx.pathLocale === undefined && hint !== null && isLeaveLocale(hint)) {
      ctx.locale = hint;
      ctx.headers.set('content-language', hint);
    }
    return leavePage(target, ctx.locale);
  },
  meta: { name: 'x.leave', auth: 'public' },
});
