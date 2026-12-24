// The keys an app's catalogs do not answer: absent, held by a placeholder nobody replaced, or a
// misspelling of one that exists. Three findings, because one fix for all three was a loop: the sync
// it named writes a placeholder, the next run counted that as missing, and named the sync again.

// why: a finding is built synchronously, and Bun.file reads only asynchronously.
import { existsSync, readFileSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { cutText, nearestName } from '@ultimat3/core';
import type { Catalog, ExtractReport, KeyUsage, Locale } from '@ultimat3/i18n';
import { catalogMissingKeys, familyIncomplete, pluralVariantsOf } from '@ultimat3/i18n';
import type { CatalogLayout } from './catalog-layout';
import { catalogFileOf, catalogLocation } from './catalog-layout';
import { commentSafe } from './comment-safe';
import type { Finding } from './output';
import { findingFrom } from './output';
import { quoteArg } from './shell-quote';

type Catalogs = Readonly<Record<Locale, Catalog>>;

/**
 * What `x i18n sync <locale>` writes for a key source names, per locale (`cmd-i18n.ts`'s
 * `runSync`). The code's own comment said "as ⟦key⟧" of every locale and every key: a non-default
 * locale gets the default's string marked, and an admin key in the default locale gets a real
 * label — a reader who went looking for the ⟦ it promised found none.
 */
const SOURCE_KEYS_WRITTEN =
  'writes each key above as a placeholder to replace with the real string: ⟦key⟧ in the default locale, ⟦the default locale’s string⟧ in any other';

/**
 * `⟦key⟧` — `@ultimat3/i18n`'s own loud miss, spelled ONCE for the whole CLI. `x i18n sync <default>`
 * writes it and the two checks below refuse it, so a second spelling would be a placeholder one
 * half of this package writes and the other half cannot see.
 */
const MISS_OPEN = '\u27E6';
const MISS_CLOSE = '\u27E7';

/** What `x i18n sync` seeds a key with when there is no catalog above it to copy a value from. */
export const loudMiss = (key: string): string => `${MISS_OPEN}${key}${MISS_CLOSE}`;

/**
 * A value that is a placeholder rather than a translation. Any `⟦…⟧`, not just `⟦<this key>⟧`:
 * an author who renames a key and leaves the old marker behind still ships a placeholder.
 */
export const isLoudMiss = (value: string | undefined): boolean =>
  value?.startsWith(MISS_OPEN) === true && value.endsWith(MISS_CLOSE);

/**
 * Whether `locale` answers `key` with a placeholder. Every spelling `definesKey` accepts is
 * checked — `pluralVariantsOf` is `@ultimat3/i18n`'s own list, the same one `auditCatalogs` uses,
 * so "defined" and "defined with a real string" can never disagree about which entries count.
 * `some`, not `every`: a plural family with one untranslated category renders `⟦items_many⟧` on
 * exactly the rows that hit it.
 */
const answersWithPlaceholder = (catalog: Catalog, key: string): boolean =>
  [key, ...pluralVariantsOf(key)].some(
    (candidate) => Object.hasOwn(catalog, candidate) && isLoudMiss(catalog[candidate]),
  );

/**
 * The audit, with every placeholder counted as the missing key it stands in for.
 *
 * `auditCatalogs` asks `Object.hasOwn` and nothing else, so a key present with ANY value is not
 * missing — including `⟦key⟧`, which is the value `x i18n sync <defaultLocale>` writes for every
 * gap it closes. Without this, following `X_CATALOG_MISSING_KEYS`'s own `fix:` turns the `i18n`
 * gate step green over strings no human has ever read: issue #249's ending, reached by running the
 * command the error recommends. The hole predates the seeding — a hand-written `"TODO"` bought the
 * same green — but one command now writes sixteen of them, so it is a hole with a shortcut to it.
 *
 * Applied HERE and not in `auditCatalogs`: `⟦…⟧` is what the CLI writes, and `@ultimat3/i18n`'s
 * audit answering "is this key defined" is a different question from "is this app shippable".
 */
export function withPlaceholdersMissing(
  report: ExtractReport,
  catalogs: Readonly<Record<Locale, Catalog>>,
): ExtractReport {
  const locales = report.locales.map((audit) => {
    const catalog = catalogs[audit.locale] ?? {};
    const known = new Set(audit.missing);
    // `required`, not `used`: `x i18n sync` seeds a reference-only key as a marker too, and a marker
    // that closed the finding would put `⟦…⟧` on the page under a green gate.
    const placeheld = report.required.filter(
      (key) => !known.has(key) && answersWithPlaceholder(catalog, key),
    );
    if (placeheld.length === 0) return audit;
    return { ...audit, missing: [...audit.missing, ...placeheld].sort() };
  });
  return { ...report, locales, ok: locales.every((audit) => audit.missing.length === 0) };
}

/** The finding with the code's own COMMAND and a comment that is true of what it writes. */
export function missingKeysFinding(
  locale: Locale,
  missing: readonly string[],
  written: string,
  layout: CatalogLayout | undefined,
): Finding {
  const at = catalogLocation(layout, locale);
  const finding = findingFrom(catalogMissingKeys(locale, missing, at));
  const [command = finding.fix] = finding.fix.split('   #');
  return { ...finding, fix: `${command}   # ${written}`, at };
}

/** The line of `file` that holds `text`; 1 where it cannot be read, so an edit still opens. */
function lineOf(root: string, file: string, text: string): number {
  const path = join(root, file);
  if (!existsSync(path)) return 1;
  const at = readFileSync(path, 'utf8')
    .split('\n')
    .findIndex((line) => line.includes(text));
  return Math.max(at, 0) + 1;
}

/**
 * The keys whose value is still a marker. No command writes the string a reader should see, so the
 * fix is the edit, at its line and with the exact text to replace.
 */
export function placeholderFinding(
  root: string,
  locale: Locale,
  keys: readonly string[],
  catalog: Catalog,
  layout: CatalogLayout | undefined,
): Finding {
  const held = keys.flatMap((key) =>
    [key, ...pluralVariantsOf(key)].filter((name) => isLoudMiss(catalog[name])),
  );
  const [first = keys[0] ?? ''] = held;
  const file = catalogFileOf(layout, locale, first);
  // As the file spells it: a quote inside a copied string is escaped there.
  const marker = JSON.stringify(catalog[first] ?? loudMiss(first)).slice(1, -1);
  const line = lineOf(root, file, marker);
  const shown = held.slice(0, 12).join(', ');
  const more = held.length > 12 ? `, +${held.length - 12} more` : '';
  const rest = held.length > 1 ? `, and the ${held.length - 1} other marker(s) the same way` : '';
  return {
    ...findingFrom(catalogMissingKeys(locale, held, file)),
    cause: `${file} still holds the placeholder x i18n sync wrote for ${held.length} key(s), and a page renders it as it stands: ${shown}${more}`,
    fix: `edit ${commentSafe(file)}:${line} — replace "${commentSafe(marker)}" with the string a reader sees${rest}; then: x i18n check --json`,
    at: file,
  };
}

/** A key no catalog defines, one slip away from a key one does. */
export interface MisspeltKey {
  readonly usage: KeyUsage;
  readonly near: string;
}

/** Two neighbouring characters swapped and nothing else: `titel` for `title`. */
function swapped(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const at = [...a].findIndex((char, index) => char !== b[index]);
  return (
    at >= 0 && a[at] === b[at + 1] && a[at + 1] === b[at] && a.slice(at + 2) === b.slice(at + 2)
  );
}

/** A key's words: `app.feedTitle2` is `app`, `feed`, `Title` and `2`. */
const WORDS = /[A-Z]?[a-z]+|[A-Z]+|\d+/g;

/**
 * Whether one word is a slip of the other. Real words crowd together one edit apart: any two
 * numbers, short words (`form`, `from`; `place`, `plane`) and every ending (`save`, `saved`;
 * `post`, `posts`). So a long word, its last letter kept; or two letters swapped, from five up.
 */
function slipOf(a: string, b: string): boolean {
  if (/\d/.test(a + b)) return false;
  const shorter = Math.min(a.length, b.length);
  if (swapped(a, b)) return shorter >= 5;
  return shorter >= 6 && a.at(-1) === b.at(-1) && nearestName(a, [b], 1) === b;
}

/** `key` and `name` differ in capitals alone, or in one word that is a slip. */
function misspells(key: string, name: string): boolean {
  if (key.toLowerCase() === name.toLowerCase()) return true;
  const typed = key.match(WORDS) ?? [];
  const meant = name.match(WORDS) ?? [];
  if (typed.length !== meant.length || key.replace(WORDS, '') !== name.replace(WORDS, '')) {
    return false;
  }
  const differing = typed.flatMap((word, at) => (word === meant[at] ? [] : [at]));
  const [at = -1] = differing;
  return (
    differing.length === 1 &&
    slipOf((typed[at] ?? '').toLowerCase(), (meant[at] ?? '').toLowerCase())
  );
}

/**
 * The missing keys that read as a misspelling of a defined one. `x i18n sync` writes none of these,
 * since a catalog that holds the misspelling makes it type-check, the one check that had caught
 * it; and it writes every other key, so a new `q2` beside `q1` is a sync away as it always was.
 */
export function misspeltKeys(report: ExtractReport, catalogs: Catalogs): readonly MisspeltKey[] {
  const defined = [...new Set(Object.values(catalogs).flatMap((one) => Object.keys(one)))];
  const nowhere = (key: string): boolean =>
    report.locales.every(
      ({ locale, missing }) =>
        missing.includes(key) && !answersWithPlaceholder(catalogs[locale] ?? {}, key),
    );
  return report.used.filter(nowhere).flatMap((key) => {
    const near = defined.find((name) => misspells(key, name));
    const usage = report.usages.find((one) => one.key === key);
    return near === undefined || usage === undefined ? [] : [{ usage, near }];
  });
}

/** Enough of a string to tell whether it is the one meant. */
const SHOWN_TEXT = 60;

/**
 * The key at its call, beside the one it is close to and that one's text. The fix leads with the
 * reading that loses nothing: the new string, written. Correcting the call instead puts the other
 * key's text on the page and takes the finding with it, so it is said second, under the one
 * condition it is right on.
 */
export function misspeltFinding(
  { usage, near }: MisspeltKey,
  locale: Locale,
  { root, catalogs, layout }: Pick<MissingKeysInput, 'root' | 'catalogs' | 'layout'>,
): Finding {
  const { key, file } = usage;
  const call = `${file}:${usage.line}`;
  const home = catalogs[locale] ?? {};
  const holder = [home, ...Object.values(catalogs)].find((one) => Object.hasOwn(one, near));
  const value = holder?.[near] ?? '';
  const text = JSON.stringify(value.length > SHOWN_TEXT ? `${cutText(value, SHOWN_TEXT)}…` : value);
  const catalog = catalogFileOf(layout, locale, near);
  const leaf = `"${near.split('.').at(-1) ?? near}": ${JSON.stringify(value)}`;
  // `near` may be another locale's alone: then this file has no line that shows the nesting.
  const as = Object.hasOwn(home, near) ? `, as "${commentSafe(near)}" on this line is` : '';
  return {
    ...findingFrom(catalogMissingKeys(locale, [key], catalog)),
    cause: `${call} names "${key}", which no catalog defines, and "${near}" is one slip away: it reads ${text}. x i18n sync leaves this key out, because a misspelling in the catalog type-checks`,
    fix: `edit ${commentSafe(catalog)}:${lineOf(root, catalog, leaf)} — add "${commentSafe(key)}" (nested${as}) with the string a reader sees; only if that is ${commentSafe(text)}, write "${commentSafe(near)}" at ${commentSafe(call)} instead; then: x i18n check --json`,
    at: call,
  };
}

export interface MissingKeysInput {
  readonly root: string;
  readonly report: ExtractReport;
  readonly catalogs: Catalogs;
  readonly layout?: CatalogLayout | undefined;
  /** The locale the others are synced from (`resolveDefaultLocale`). */
  readonly from: Locale | undefined;
}

/**
 * The file half: a key source uses that a locale's catalog does not define, or defines with a
 * placeholder. Built here rather than in `cmd-i18n.ts` because `x verify`'s `i18n` step reports
 * the same findings, and a second construction of them is two renderers of one fact waiting to drift.
 */
export function missingKeyFindings(input: MissingKeysInput): readonly Finding[] {
  const { root, report, catalogs, layout, from } = input;
  const misspelt = misspeltKeys(report, catalogs);
  const slips = new Set(misspelt.map(({ usage }) => usage.key));
  const missing = report.locales.flatMap(({ locale, missing: keys }) => {
    const catalog = catalogs[locale] ?? {};
    const held = keys.filter((key) => answersWithPlaceholder(catalog, key));
    const absent = keys.filter((key) => !held.includes(key) && !slips.has(key));
    return [
      ...(absent.length === 0 ? [] : [absentFinding(locale, absent, input)]),
      ...(held.length === 0 ? [] : [placeholderFinding(root, locale, held, catalog, layout)]),
    ];
  });
  const [first] = report.locales;
  const home = from ?? first?.locale;
  // A select or ordinal family with no `_other` renders `⟦key⟧` for every value it does not name:
  // the same loud miss, one family wide, so the same gate refuses it.
  const incomplete = report.locales
    .filter((audit) => audit.incomplete.length > 0)
    .map((audit) => {
      const at = catalogLocation(layout, audit.locale);
      return { ...findingFrom(familyIncomplete(audit.locale, audit.incomplete, at)), at };
    });
  return [
    ...(home === undefined ? [] : misspelt.map((slip) => misspeltFinding(slip, home, input))),
    ...missing,
    ...incomplete,
  ];
}

/**
 * `x i18n sync <locale>` copies from the default locale, so a key that one lacks too is written
 * there first: the second locale's sync alone added nothing, and named itself again.
 */
function absentFinding(
  locale: Locale,
  absent: readonly string[],
  { catalogs, layout, from, report }: MissingKeysInput,
): Finding {
  const finding = missingKeysFinding(locale, absent, SOURCE_KEYS_WRITTEN, layout);
  if (from === undefined || from === locale || catalogs[from] === undefined) return finding;
  const owed = report.locales.find((audit) => audit.locale === from)?.missing ?? [];
  if (!absent.some((key) => owed.includes(key))) return finding;
  return {
    ...finding,
    fix: `x i18n sync ${quoteArg(from)} && x i18n sync ${quoteArg(locale)}   # ${SOURCE_KEYS_WRITTEN}`,
  };
}
