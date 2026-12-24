// XML/HTML escaping and tag emission. The character table is `@ultimat3/core`'s `escapeHtml`; this
// file adds only what XML needs on top of it — the characters XML cannot carry at all — because a
// sitemap, a feed and a <head> tag all fail the same way on an unescaped ampersand.

import { escapeHtml, trimTrailingSlashes } from '@ultimat3/core';

/**
 * The characters XML 1.0 excludes from `Char`: the C0 controls other than tab, LF and CR, and the
 * two non-characters at the end of the BMP.
 *
 * They are dropped rather than escaped because XML 1.0 offers no way to write one — `&#1;` is
 * illegal for exactly the same reason the raw byte is, so an emitter's only total move is to omit
 * it. And it has to happen HERE, in the escaper every element, attribute and CDATA section goes
 * through: one such byte in one `FeedItem` title makes the whole document not well-formed, and a
 * reader answers that with "invalid XML" rather than with the 49 items it could have parsed. A
 * scraped title, a paste out of a word processor and a `\x00` a `text` column stored without
 * complaint all produce one.
 */
// The same exemption `@ultimat3/core`'s `error-render.ts` and `@ultimat3/schema`'s `errors.ts`
// take, for the same reason.
// biome-ignore lint/suspicious/noControlCharactersInRegex: naming them is the point.
const ILLEGAL_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/** Never a surrogate range: an astral character is a legal PAIR, and half of one is worse. */
const legal = (value: string): string => value.replace(ILLEGAL_XML, '');

/**
 * Element text and attribute values alike: the XML-illegal characters dropped, then core's one
 * character table. `&#39;` is a numeric reference, so the same output is well-formed XML and valid
 * HTML — which is why the `<head>` tags and `<picture>` markup this package writes use it too.
 */
export function escapeXml(value: string): string {
  return escapeHtml(legal(value));
}

export function xmlElement(name: string, text: string): string {
  return `<${name}>${escapeXml(text)}</${name}>`;
}

/** CDATA suspends MARKUP, never the character rule — `legal` applies here exactly as above. */
export function cdata(value: string): string {
  return `<![CDATA[${legal(value).replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
}

export function attributes(attrs: Readonly<Record<string, string>>): string {
  return Object.entries(attrs)
    .map(([key, value]) => ` ${key}="${escapeXml(value)}"`)
    .join('');
}

/**
 * Join a base URL and a path without producing `//` or dropping a segment.
 *
 * A trailing slash the PATH declares is kept: `/blog/` and `/blog` are different resources, and
 * this builds every `<loc>` (`sitemap.ts`) and every canonical (`meta.ts`), so stripping it made a
 * trailing-slash site publish URLs that redirect. Only the bare-root join — `''` or `'/'` — has
 * nothing to keep, and it collapses to the base.
 *
 * What comes back is a URL: a space, a quote or raw UTF-8 in the path is escaped (`urlEscaped`).
 */
export function absoluteUrl(baseUrl: string, path: string): string {
  if (/^https?:\/\//.test(path)) return urlEscaped(path);
  const base = trimTrailingSlashes(baseUrl);
  const rest = path.replace(/^\/+/, '');
  return rest === '' ? base : urlEscaped(`${base}/${rest}`);
}

/** A character RFC 3986 gives no URL: anything outside printable ASCII, and the eight it leaves out. */
const NOT_IN_A_URL = /[^\x21-\x7E]|["<>\\^`{|}]/;

/**
 * As the WHATWG serialiser writes it, `%20` left as it is — and only when something needs it: one that
 * is already a URL comes back byte for byte, never re-spelled (a default port, a dot segment).
 */
const urlEscaped = (url: string): string =>
  NOT_IN_A_URL.test(url) ? (URL.parse(url)?.href ?? url) : url;
