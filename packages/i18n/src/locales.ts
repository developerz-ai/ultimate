/**
 * Locale resolution only: the supported set, the default, tag normalization and
 * HTTP `Accept-Language` negotiation. Knows nothing about catalogs or interpolation.
 */

import { DEFAULT_LOCALE } from '@ultimat3/core/page';
import { localeUnsupported } from './errors';

/** A normalized BCP-47 tag — primary subtag, lowercase (`pt`), or `lang-script` (`zh-hant`). */
export type Locale = string;

/** Locales the framework's own catalogs may ship for. Apps narrow or extend this set. */
export const SUPPORTED_LOCALES: readonly Locale[] = [
  'en',
  'es',
  'pt',
  'fr',
  'de',
  'it',
  'nl',
  'pl',
  'ru',
  'uk',
  'tr',
  'cs',
  'sv',
  'da',
  'nb',
  'fi',
  'el',
  'ro',
  'hu',
  'ar',
  'he',
  'fa',
  'ur',
  'hi',
  'id',
  'vi',
  'th',
  'ja',
  'ko',
  'zh',
];

// Direction is `@ultimat3/core`'s (`locale-direction.ts`), so a browser chunk that needs only
// `directionOf` does not reach this barrel and the framework catalog it installs (issue #490). The
// TYPE is re-exported because `LocaleResolution.direction` names it; the functions are not — their
// one import path is `@ultimat3/core`.
export type { Direction } from '@ultimat3/core';

/** How a tag is compared: lowercase, hyphenated. */
const comparable = (tag: string): string => tag.toLowerCase().replace(/_/g, '-');

/**
 * The registered spelling of `lower`, compared case-insensitively. A registered `pt-BR` used to
 * be compared EXACTLY against a request tag this function had just lowercased, so `pt-BR` from a
 * query, a cookie or a header never matched it and every such request fell back.
 */
function registered(lower: string, supported: readonly Locale[]): Locale | undefined {
  return supported.find((locale) => comparable(locale) === lower);
}

/**
 * `zh-hans` for `zh-cn`: the script Unicode's likely-subtags data gives a tag that spells none; a
 * spelled one is kept. `undefined` when the data has none or `Intl` cannot parse the tag.
 */
export function impliedScriptTag(lower: string): string | undefined {
  try {
    const { language, script } = new Intl.Locale(lower).maximize();
    return script === undefined ? undefined : `${language}-${script}`.toLowerCase();
  } catch {
    // A header is the client's text: a malformed tag is one nobody registered, never a 500.
    return undefined;
  }
}

/** A subtag that names a variant (`valencia`, `1996`), no script and no region: BCP 47 tells by length. */
const isVariant = (subtag: string): boolean => /^(?:[a-z\d]{5,8}|\d[a-z\d]{3})$/i.test(subtag);

/**
 * The tags whose strings suit `lower`, the nearest last: `zh`, `zh-hans`, `zh-sg`, `zh-hans-sg` for
 * `zh-hans-sg`. The script it implies stands beside the one it spells, a variant outlives the region
 * (`ca-valencia` is nearer to `ca-es-valencia` than `ca-es`), and an extension (`-u-nu-latn`) says
 * nothing of whose words they are. The tag alone where `Intl` cannot parse it.
 */
export function tagLineage(lower: string): readonly string[] {
  try {
    const { language, region, baseName } = new Intl.Locale(lower);
    const script = impliedScriptTag(lower)?.split('-')[1];
    const written = script === undefined ? [language] : [language, `${language}-${script}`];
    const variant = baseName.split('-').slice(1).filter(isVariant);
    const spelled = (...rest: readonly string[]): readonly string[] =>
      rest.length === 0 ? [] : written.map((tag) => [tag, ...rest].join('-'));
    const place = region === undefined ? [] : [region];
    const lineage = [
      ...written,
      ...spelled(...place),
      ...spelled(...variant),
      ...spelled(...place, ...variant),
    ];
    return [...lineage, baseName, lower].map((tag) => tag.toLowerCase());
  } catch {
    return [lower];
  }
}

/**
 * Strip region, match case-insensitively, answer the REGISTERED spelling, fall back to the default.
 * `pt-BR` → `pt-BR` when that tag is registered, else `pt`; `ZH-Hant-TW` → `zh-hant` (or
 * `zh-Hant`, as registered) when that tag is supported, else `zh`. Last, the script the tag
 * implies: `zh-CN` → `zh-Hans` and `zh-TW` → `zh-Hant` where the app registered no `zh`.
 */
export function normalizeLocale(
  tag?: string | null,
  supported: readonly Locale[] = SUPPORTED_LOCALES,
  fallback: Locale = DEFAULT_LOCALE,
): Locale {
  if (!tag) return fallback;
  const lower = comparable(tag.trim());
  if (lower.length === 0 || lower === '*') return fallback;
  const whole = registered(lower, supported);
  if (whole !== undefined) return whole;

  const segments = lower.split('-');
  const primary = segments[0] ?? '';
  // `lang-script` is a distinct written form (zh-hant vs zh-hans) — try it before dropping to `lang`.
  const script = segments[1];
  if (script !== undefined && script.length === 4) {
    const withScript = registered(`${primary}-${script}`, supported);
    if (withScript !== undefined) return withScript;
  }
  const bare = registered(primary, supported);
  if (bare !== undefined) return bare;
  // Asked only for a language the app registers with a subtag: a header names thousands.
  if (!supported.some((locale) => comparable(locale).startsWith(`${primary}-`))) return fallback;
  const implied = impliedScriptTag(lower);
  return (implied === undefined ? undefined : registered(implied, supported)) ?? fallback;
}

/** Same as `normalizeLocale` but loud: use where an unknown locale is a caller bug. */
export function assertSupportedLocale(
  tag: string,
  supported: readonly Locale[] = SUPPORTED_LOCALES,
): Locale {
  const normalized = normalizeLocale(tag, supported, '');
  if (normalized === '') throw localeUnsupported(tag, supported);
  return normalized;
}

export function isSupportedLocale(
  tag: string,
  supported: readonly Locale[] = SUPPORTED_LOCALES,
): boolean {
  return normalizeLocale(tag, supported, '') !== '';
}

export interface LanguageRange {
  tag: string;
  quality: number;
}

/** A plain non-negative decimal — `0.8`, `1`, `.5`. No sign, no exponent, one point. */
const Q_VALUE = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * How many ranges of one header are read. A browser sends a handful; the header is the client's, and
 * each range is matched against every supported locale on every request: 16 KB of `qq,` held the
 * event loop for 60 ms before the request had an actor or a limit.
 */
export const MAX_LANGUAGE_RANGES = 50;

/**
 * Parse `Accept-Language: en-GB,en;q=0.9,fr-CH;q=0.8,*;q=0.5` into ranges sorted by
 * quality descending, ties resolved by header order (stable sort). The first `MAX_LANGUAGE_RANGES`
 * of them: the rest is not read.
 */
export function parseAcceptLanguage(header?: string | null): LanguageRange[] {
  if (!header) return [];
  const ranges: LanguageRange[] = [];
  for (const part of header.split(',', MAX_LANGUAGE_RANGES)) {
    const [rawTag, ...params] = part.trim().split(';');
    const tag = rawTag?.trim();
    if (!tag) continue;
    let quality = 1;
    for (const param of params) {
      // The value is captured WHATEVER it is and judged after. Capturing digits only meant
      // `q=abc` did not match at all, so the default of 1 stood: a malformed range outranked
      // every well-formed one. A `q` that is not a plain decimal is a range nobody can rank — 0.
      const match = /^\s*q\s*=(.*)$/i.exec(param);
      if (match?.[1] !== undefined) {
        const value = match[1].trim();
        quality = Q_VALUE.test(value) ? Math.min(Number.parseFloat(value), 1) : 0;
      }
    }
    if (quality > 0) ranges.push({ tag: tag.toLowerCase(), quality });
  }
  return ranges.sort((a, b) => b.quality - a.quality);
}

/**
 * Pick the best supported locale for an `Accept-Language` header.
 * `*` matches the fallback rather than the first supported locale — a wildcard is
 * "no preference", not "any language you have".
 */
export function negotiateLocale(
  acceptLanguage?: string | null,
  supported: readonly Locale[] = SUPPORTED_LOCALES,
  fallback: Locale = DEFAULT_LOCALE,
): Locale {
  for (const { tag } of parseAcceptLanguage(acceptLanguage)) {
    if (tag === '*') return fallback;
    const match = normalizeLocale(tag, supported, '');
    if (match !== '') return match;
  }
  return fallback;
}
