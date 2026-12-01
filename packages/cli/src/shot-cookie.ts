// `x shot --cookie name=value[,name=value]` — cookies set in the browser before the first
// navigation, so a page is photographed with a cookie-held choice (consent, a dismissed banner)
// already made. Read here, before anything boots; scoped to the app's own origin once it exists.

import type { ShotCookie } from './browser-launcher-port';
import { BadFlagError } from './errors';

/** RFC 6265 `token` for a name; a value may not carry what ends or splits a Cookie header. */
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_VALUE = /^[^\s;,"\\]*$/;

const COOKIE_FIX = 'x shot / --cookie consent=granted --json';

export interface ShotCookiePair {
  readonly name: string;
  readonly value: string;
}

/**
 * One `name=value`, checked by the one rule `--cookie` and `--cookie-file` share. `where` is what a
 * refusal names — a file's line number, never its text: the value is the secret. `fix` is the
 * caller's own channel, so a refused file line is never steered onto argv.
 */
export function readCookiePair(
  flag: string,
  pair: string,
  where: string | undefined,
  fix: string,
): ShotCookiePair {
  const refuse = (reason: string): never => {
    throw new BadFlagError({ flag, command: 'shot', reason, fix });
  };
  const shown = where === undefined ? `"${pair}"` : where;
  const at = pair.indexOf('=');
  if (at < 0) return refuse(`${shown} has no "=" — a cookie is name=value`);
  const name = pair.slice(0, at).trim();
  const value = pair.slice(at + 1).trim();
  if (!COOKIE_NAME.test(name)) {
    return refuse(`${where === undefined ? `"${name}"` : where} is not a cookie name`);
  }
  if (!COOKIE_VALUE.test(value)) {
    const owner = where === undefined ? `the value of "${name}"` : `the value on ${where}`;
    return refuse(`${owner} holds a space, ";", ",", a quote or a backslash`);
  }
  return { name, value };
}

/** The pairs `--cookie` names, in order; absent or empty is none. */
export function readCookieFlag(raw: string | undefined): readonly ShotCookiePair[] {
  if (raw === undefined || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((pair) => readCookiePair('cookie', pair, undefined, COOKIE_FIX));
}

/**
 * The attributes a cookie-name prefix requires (RFC 6265bis §4.1.3): without them the browser
 * refuses the cookie ("Sanitizing cookie failed"), so a signed-in app's `__Host-` session could
 * not be set. Chrome matches the prefixes case-insensitively (`__host-` too), and counts
 * http://localhost and loopback addresses as secure, so `Secure` holds on the dev server too.
 */
const prefixAttributes = (name: string): Pick<ShotCookie, 'secure' | 'path'> => {
  const lower = name.toLowerCase();
  if (lower.startsWith('__host-')) return { secure: true, path: '/' };
  if (lower.startsWith('__secure-')) return { secure: true };
  return {};
};

/** Each pair for the app under test: the server's own URL, so no cookie reaches another host. */
export const shotCookies = (pairs: readonly ShotCookiePair[], url: string): readonly ShotCookie[] =>
  pairs.map((pair) => ({ ...pair, url, ...prefixAttributes(pair.name) }));
