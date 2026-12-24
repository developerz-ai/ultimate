// What a response's `Set-Cookie` lines ask to be kept, as the cookies a browser would keep: RFC 6265
// §5.2 (the line) and §5.3 (the scope). The jar itself is the browser's; this only reads the header.
//
// The scope half is a SECURITY rule, `cookie-scope.ts`'s twin: a site may set a cookie for itself and
// for the domains above it, never for a neighbour, and never `Secure` over plaintext.

import { cookieDomainMatches, isTrustworthy } from './cookie-scope';
import type { ScrapeCookie } from './target';

export type SameSite = 'Strict' | 'Lax' | 'None';

/** A cookie as received. `expires` is epoch SECONDS, the unit CDP and puppeteer both take. */
export interface ReceivedCookie extends ScrapeCookie {
  readonly sameSite?: SameSite | undefined;
}

/** A browser ignores a name and value longer than this together (RFC 6265bis §5.6). */
const MAX_PAIR_CHARS = 4_096;
/** An instant long gone: the browser's own spelling of "delete this one". */
const EXPIRED = 1;
const SAME_SITE: ReadonlyMap<string, SameSite> = new Map([
  ['strict', 'Strict'],
  ['lax', 'Lax'],
  ['none', 'None'],
]);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** `[name, value]` at the first `=`, both trimmed; no `=` leaves `whole` naming the side it is. */
function pairOf(text: string, whole: 'name' | 'value'): readonly [string, string] {
  const equals = text.indexOf('=');
  if (equals === -1) return whole === 'name' ? [text.trim(), ''] : ['', text.trim()];
  return [text.slice(0, equals).trim(), text.slice(equals + 1).trim()];
}

/**
 * A cookie date, in epoch seconds (RFC 6265 §5.1.1): whatever order its parts are written in, and
 * always UTC. Never `Date.parse`, which reads a date with no zone as this machine's and turns the
 * common `Expires=0` into a year.
 */
function cookieDate(text: string): number | undefined {
  let time: readonly number[] | undefined;
  let day: number | undefined;
  let month: number | undefined;
  let year: number | undefined;
  for (const part of text.toLowerCase().split(/[^0-9a-z:]+/)) {
    const clock = /^(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(part);
    if (clock !== null && time === undefined) time = clock.slice(1).map(Number);
    else if (/^\d{1,2}$/.test(part) && day === undefined) day = Number(part);
    else if (month === undefined && MONTHS.includes(part.slice(0, 3))) {
      month = MONTHS.indexOf(part.slice(0, 3));
    } else if (/^\d{2,4}$/.test(part) && year === undefined) year = Number(part);
  }
  if (time === undefined || day === undefined || month === undefined || year === undefined) {
    return undefined;
  }
  if (year < 70) year += 2_000;
  else if (year < 100) year += 1_900;
  const [hour = 0, minute = 0, second = 0] = time;
  if (year < 1_601 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return undefined;
  }
  return Date.UTC(year, month, day, hour, minute, second) / 1_000;
}

/** RFC 6265 §5.1.4: the request's directory, for a cookie that names no absolute path. */
const defaultPath = (pathname: string): string =>
  pathname.slice(0, pathname.lastIndexOf('/')) || '/';

/** When it goes, in epoch seconds: `Max-Age` outranks `Expires`; neither leaves a session cookie. */
function expiryOf(attributes: ReadonlyMap<string, string>, now: Date): number | undefined {
  const maxAge = attributes.get('max-age') ?? '';
  if (/^-?\d+$/.test(maxAge)) {
    const seconds = Number(maxAge);
    return seconds <= 0 ? EXPIRED : now.getTime() / 1_000 + seconds;
  }
  const at = cookieDate(attributes.get('expires') ?? '');
  return at === undefined ? undefined : Math.max(EXPIRED, at);
}

/** The stored domain — a leading dot is domain-wide, none is this host alone — or a refusal. */
function domainOf(host: string, attribute: string | undefined): string | undefined {
  const asked = (attribute ?? '').replace(/^\./, '').toLowerCase();
  if (asked === '') return host;
  // An address has no domains above it: `Domain=` its own is no wider than none, any other a refusal.
  if (/^[\d.]+$|^\[/.test(host)) return asked === host ? host : undefined;
  return cookieDomainMatches(host, `.${asked}`) ? `.${asked}` : undefined;
}

function cookieFrom(line: string, url: URL, now: Date): ReceivedCookie | undefined {
  const [pair = '', ...rest] = line.split(';');
  const [name, value] = pairOf(pair, 'value');
  if ((name === '' && value === '') || name.length + value.length > MAX_PAIR_CHARS)
    return undefined;
  // The last of a repeated attribute wins, as §5.3 reads its list.
  const attributes = new Map(
    rest.map((text) => {
      const [key, given] = pairOf(text, 'name');
      return [key.toLowerCase(), given] as const;
    }),
  );
  const domain = domainOf(url.hostname, attributes.get('domain'));
  const secure = attributes.has('secure');
  if (domain === undefined || (secure && !isTrustworthy(url))) return undefined;
  const path = attributes.get('path') ?? '';
  const expires = expiryOf(attributes, now);
  const sameSite = SAME_SITE.get(attributes.get('samesite')?.toLowerCase() ?? '');
  return {
    name,
    value,
    domain,
    path: path.startsWith('/') ? path : defaultPath(url.pathname),
    ...(expires === undefined ? {} : { expires }),
    httpOnly: attributes.has('httponly'),
    secure,
    ...(sameSite === undefined ? {} : { sameSite }),
  };
}

/** Every cookie `headers` sets that `url` is entitled to set, in the order the site wrote them. */
export function cookiesSetBy(headers: Headers, url: string, now: Date): readonly ReceivedCookie[] {
  const lines = headers.getSetCookie();
  if (lines.length === 0) return [];
  const from = new URL(url);
  return lines.flatMap((line) => cookieFrom(line, from, now) ?? []);
}
