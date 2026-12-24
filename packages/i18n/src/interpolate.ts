/**
 * `{var}` substitution and key selection: CLDR plurals, ordinals and `select` families.
 * Pure string work: it never reads a catalog and never resolves a locale.
 */

import { cachedFormatter, canonicalLocale } from '@ultimat3/core/page';

export type InterpolationValue = string | number | boolean;
export type InterpolationVars = Record<string, InterpolationValue>;

/** CLDR plural categories, in the order we probe catalog suffixes. */
export const PLURAL_CATEGORIES: readonly Intl.LDMLPluralRule[] = [
  'zero',
  'one',
  'two',
  'few',
  'many',
  'other',
];

const PLACEHOLDER = /\{\{|\}\}|\{([^{}\s]+)\}/g;

/**
 * Replace `{name}` with `vars.name`. `{{` and `}}` escape a literal brace.
 * An unknown variable renders loudly as `⟦name⟧` for the same reason a missing key
 * does: a silently blank slot ships to production, a bracketed one does not.
 *
 * Only an OWN property of `vars` is a variable. A plain object inherits `constructor`,
 * `toString` and the rest, so `{constructor}` would have rendered a function's source into a
 * page — the same prototype walk `catalog.ts` avoids by nesting into null-prototype nodes.
 *
 * The fast path tests both braces because `}}` un-escapes without a `{` in sight: skipping on
 * `{` alone left `'a}}b'` unchanged while `'{{a}}b'` collapsed, which is one escape with two
 * meanings.
 */
export function interpolate(template: string, vars?: InterpolationVars): string {
  if (!template.includes('{') && !template.includes('}')) return template;
  return template.replace(PLACEHOLDER, (match, name: string | undefined) => {
    if (match === '{{') return '{';
    if (match === '}}') return '}';
    if (name === undefined) return match;
    const value = vars !== undefined && Object.hasOwn(vars, name) ? vars[name] : undefined;
    if (value === undefined) return `⟦${name}⟧`;
    return String(value);
  });
}

/** Variable names a template expects — used by the extractor to flag arity drift. */
export function placeholdersOf(template: string): string[] {
  const names = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER)) {
    const name = match[1];
    if (name !== undefined) names.add(name);
  }
  return [...names];
}

/**
 * Pick the plural category for `count` in `locale` via `Intl.PluralRules` — CLDR
 * categories, never an English `n === 1` check. `pl` has one/few/many/other, `ar`
 * adds zero/two: a two-branch translator is wrong in both.
 */
export function pluralCategory(count: number, locale: string): Intl.LDMLPluralRule {
  return pluralRulesFor(locale).select(count);
}

/**
 * Candidate keys for a plural lookup, most specific first.
 *
 * `items` + count 5 in `pl` → `items_many`, `items_plural`, `items_other`, `items`, `items_one`.
 * `items` + count 1 in `pl` → `items_one`, `items`, `items_plural`, `items_other`.
 * `_plural` is the two-form authoring shortcut from the house style; the `_<category>`
 * suffixes are what a 3+ form locale needs.
 *
 * Both chains END on the same four candidates — `key`, `_one`, `_plural`, `_other` — because those
 * are exactly what `Translator.has()` answers true for, and `has()` is what a caller GUARDS a
 * render with (`packages/mail/src/render.ts:48`). A chain narrower than `has()` puts ⟦key⟧ into
 * copy a guard had just promised was renderable. Only the ORDER differs by category, and that is
 * the point: for `one` the bare key is the singular half of the two-form shortcut, so it outranks
 * the plural forms; everywhere else it is the last-resort singular.
 */
export function pluralKeyCandidates(key: string, count: number, locale: string): string[] {
  const category = pluralCategory(count, locale);
  const chain =
    category === 'one'
      ? [`${key}_one`, key, `${key}_plural`, `${key}_other`]
      : [`${key}_${category}`, `${key}_plural`, `${key}_other`, key, `${key}_one`];
  // `other` names itself twice without this — the duplicate is harmless and was the tell that the
  // list had never been exercised.
  return [...new Set(chain)];
}

/** First candidate that exists, per the caller's `has` predicate; falls back to `key`. */
export function selectPluralKey(
  key: string,
  count: number,
  locale: string,
  has: (candidate: string) => boolean,
): string {
  for (const candidate of pluralKeyCandidates(key, count, locale)) {
    if (has(candidate)) return candidate;
  }
  return key;
}

/** A `select` value that can be part of a key: anything else selects nothing, never a stray key. */
const SELECT_VALUE = /^[A-Za-z0-9-]{1,32}$/;

/**
 * The family stems `t(key, { select, ordinal })` reads, most specific first: `select` picks
 * `<key>_select_<value>` then `<key>_select_other`; `ordinal` picks `<key>_ordinal_<category>` (CLDR's
 * ORDINAL rules: `en` 1 one, 2 two, 3 few, 4 other, 11 other) then `<key>_ordinal_other`. Both
 * compose, select outermost: `invite_select_female_ordinal_one`. Empty when neither var selects.
 */
export function familyStems(
  key: string,
  vars: InterpolationVars | undefined,
  locale: string,
): string[] {
  const select = vars?.['select'];
  const ordinal = vars?.['ordinal'];
  const selects = typeof select === 'string' && SELECT_VALUE.test(select);
  const ordinals = typeof ordinal === 'number' && Number.isFinite(ordinal);
  if (!selects && !ordinals) return [];
  let stems = [key];
  if (selects) stems = [...new Set([`${key}_select_${select}`, `${key}_select_other`])];
  if (ordinals) {
    const category = ordinalRulesFor(locale).select(ordinal);
    stems = stems.flatMap((stem) => [
      ...new Set([`${stem}_ordinal_${category}`, `${stem}_ordinal_other`]),
    ]);
  }
  return stems;
}

/**
 * The catalog entry one `t(key, vars)` reads. The ONE selection: `t()` and `recordingTranslator`
 * both call it, so a new selecting var is added here and neither can answer differently. A family
 * (`select`, `ordinal`) is asked first, each stem with `count`'s plural chain when there is one; a
 * family the catalog does not define falls through to the key's own plural, as before.
 */
export function selectMessageKey(
  key: string,
  vars: InterpolationVars | undefined,
  locale: string,
  has: (candidate: string) => boolean,
): string {
  const count = vars?.['count'];
  const counted = typeof count === 'number' && Number.isFinite(count);
  const first = (stems: readonly string[]): string | undefined => {
    for (const stem of stems) {
      const found = (counted ? pluralKeyCandidates(stem, count, locale) : [stem]).find(has);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const family = first(familyStems(key, vars, locale));
  if (family !== undefined) return family;
  const own = counted ? selectPluralKey(key, count, locale, has) : key;
  if (has(own)) return own;
  // `Translator.has()` is true on `_select_other`/`_ordinal_other` alone, so a guarded `t(key)`
  // without (or with an unusable) family var reaches them last — never a ⟦key⟧ after the guard.
  return first([`${key}_select_other`, `${key}_ordinal_other`]) ?? own;
}

/** All suffixed variants of `key` a locale could legitimately define. */
export function pluralVariantsOf(key: string): string[] {
  return [`${key}_plural`, ...PLURAL_CATEGORIES.map((category) => `${key}_${category}`)];
}

const rulesCache = new Map<string, Intl.PluralRules>();
const ordinalCache = new Map<string, Intl.PluralRules>();

/** `pluralRulesFor`'s bound and canonical key, for CLDR's ordinal rules: "1st", "2nd", "3rd". */
function ordinalRulesFor(locale: string): Intl.PluralRules {
  const tag = canonicalLocale(locale) ?? 'en';
  return cachedFormatter(ordinalCache, tag, () => {
    try {
      return new Intl.PluralRules(tag, { type: 'ordinal' });
    } catch {
      return new Intl.PluralRules('en', { type: 'ordinal' });
    }
  });
}

/**
 * Bounded and canonically keyed, because `locale` reaches here from an `Accept-Language` header
 * through `t()`. Keyed raw into an unbounded `Map`, every distinct spelling a client sent bought a
 * PERMANENT `Intl.PluralRules` — memory the client chooses. `canonicalLocale` collapses `EN-us`
 * and `en-US` onto one key and `cachedFormatter` caps the rest; neither half is sufficient alone,
 * which is why both come from the one place `@ultimat3/money` and `@ultimat3/time` read them from.
 */
function pluralRulesFor(locale: string): Intl.PluralRules {
  // The canonical tag is the key AND what reaches `Intl`, so the rules a key answers with never
  // depend on which spelling of it arrived first. A tag `canonicalLocale` refuses is not a locale
  // at all and this function already degrades to English for it — so `en` is the key too, rather
  // than one bounded slot per junk string a client chose to send.
  const tag = canonicalLocale(locale) ?? 'en';
  return cachedFormatter(rulesCache, tag, () => {
    try {
      return new Intl.PluralRules(tag);
    } catch {
      // An unknown tag would throw inside Intl; degrade to `en` rather than break a render.
      return new Intl.PluralRules('en');
    }
  });
}
