// Every finding about an app's strings, and the one composition `x i18n check` and `x verify`'s
// `i18n` step both report — two callers, one answer, so the command and the gate can never
// disagree.
//
// The runtime half is here because nothing else could ask it: `i18n-audit.ts` compares source
// against files on disk and was green for every string of a shipped app whose catalog module
// nothing imported (issue #249).

// why: Bun ships no path API, so `join` is the only way to reach the app's own i18n module on
// the host's separator.
import { join } from 'node:path';
import type { Catalog, Extraction, Locale } from '@ultimat3/i18n';
import {
  auditCatalogs,
  catalogFor,
  catalogRegistrationGaps,
  catalogsNeverRegistered,
  catalogUnregistered,
  registeredLocales,
} from '@ultimat3/i18n';
import { APP_CATALOGS_PATH } from '@ultimat3/i18n/app-catalogs';
import { mountedAdminKeys } from './admin-catalog-keys';
import type { LoadedApp } from './app-load';
import { loadApp } from './app-load';
import type { CatalogLayout } from './catalog-layout';
import { catalogLocation } from './catalog-layout';
import type { DuplicateProbe } from './duplicate-packages';
import { duplicateCause, duplicateFinding, findDuplicateInstalls } from './duplicate-packages';
import { auditApp, resolveDefaultLocale } from './i18n-audit';
import { localeParityFindings } from './i18n-locale-parity';
import {
  isLoudMiss,
  missingKeyFindings,
  missingKeysFinding,
  placeholderFinding,
  withPlaceholdersMissing,
} from './i18n-registration-keys';
import { mailPreviewFindings } from './mail-preview-findings';
import type { Finding } from './output';
import { findingFrom } from './output';
import { quoteArg } from './shell-quote';
import { CATALOG_ROOT } from './templates/locales';

// `i18n-audit.ts` seeds with the marker this check refuses: one spelling, read from here.
export { isLoudMiss, loudMiss, withPlaceholdersMissing } from './i18n-registration-keys';

/** The one package this check probes for a duplicate: its registry is the one it reads. */
const I18N_PKG = '@ultimat3/i18n';

/**
 * What this check needs of a boot. The seam is injected so a fixture can be exactly "the app
 * loaded and registered nothing" — the shipped shape of the bug — without a temp directory that
 * can resolve `@ultimat3/*`. `loadApp` is the production value, and it is the same call
 * `serveApp` makes: asking a different loader than the server uses would prove nothing.
 */
export type AppLoader = (root: string) => Promise<Pick<LoadedApp, 'findings' | 'locales'>>;

export interface RegistrationInput {
  readonly root: string;
  /** The catalogs on disk, parsed — `packages/i18n/catalogs/*.json` and `catalogs/<locale>/`. */
  readonly catalogs: Readonly<Record<Locale, Catalog>>;
  /** Each locale's form on disk, so a finding names the file or directory it is about. */
  readonly layout?: CatalogLayout;
  readonly extraction: Extraction;
  readonly ignoreUnused: readonly string[];
  readonly load?: AppLoader;
  /** The duplicate-install probe; `findDuplicateInstalls` is the production value. */
  readonly duplicates?: DuplicateProbe;
  /** Keys a mounted admin derives, read after the load; `mountedAdminKeys` is the production value. */
  readonly adminKeys?: () => Promise<readonly string[]>;
}

export interface RegistrationReport {
  readonly ok: boolean;
  readonly findings: readonly Finding[];
  /** Keys that would render a loud miss because registration never happened. */
  readonly unregistered: number;
  /** How many locales are affected — one row of the summary's "across N locale(s)". */
  readonly locales: number;
  /** Which shipped locales the registry cannot fully answer — the `registered` column's `no`. */
  readonly unregisteredLocales: readonly Locale[];
  /** Every locale the registry holds after the load, sorted. Empty is not possible in a real
   * boot: the framework's own catalog is the base layer, so `['en']` is the floor. */
  readonly registered: readonly Locale[];
  /** The app's own `defineCatalogs({ default })`, as the load left it. */
  readonly defaultLocale: Locale;
}

/**
 * The app ships nothing on disk, so there is no file to diff — the only evidence left is whether
 * the keys source actually uses resolve. Audited through `auditCatalogs` rather than a fresh
 * `hasOwn` loop, because a plural family is defined as `n_one`/`n_other` and a bare lookup of the
 * stem `n` would report every plural in the app as unresolved.
 */
function unresolvedUsedKeys(input: RegistrationInput, locale: Locale): readonly string[] {
  const report = auditCatalogs({
    extraction: input.extraction,
    catalogs: { [locale]: catalogFor(locale) },
    ignoreUnused: input.ignoreUnused,
  });
  return report.locales[0]?.missing ?? [];
}

/** What `X_PACKAGE_DUPLICATED`'s fix runs once the install is one copy again. */
const RECHECK = 'x i18n check --json';

export async function checkRegistration(input: RegistrationInput): Promise<RegistrationReport> {
  // Importing the app's modules IS the registration, in this process exactly as in the server's.
  const app = await (input.load ?? loadApp)(input.root);

  // Asked BEFORE the registry is: two copies of `@ultimat3/i18n` in one app are two registries,
  // and every gap below is then a symptom of the install, not of where `defineCatalogs()` sits.
  // Reported even with no gap — the CLI may share the app's index module's copy while a page in
  // another workspace reads the other, which renders `⟦key⟧` under a green gate.
  const duplicate = (await (input.duplicates ?? findDuplicateInstalls)(input.root, [I18N_PKG]))[0];
  const gaps = catalogRegistrationGaps(input.catalogs);
  const index = await indexSource(input.root);
  const findings: Finding[] =
    duplicate === undefined ? [] : [duplicateFinding(input.root, duplicate, RECHECK)];
  for (const gap of gaps) {
    const at = catalogLocation(input.layout, gap.locale);
    const finding = findingFrom(catalogUnregistered({ ...gap, file: at }));
    findings.push(
      duplicate === undefined
        ? { ...finding, ...unregisteredFix(gap.locale, index), at }
        : // The registry's own fix names a source edit — move the `defineCatalogs()` call — that an
          // agent following it performs on a file that is already right (one adopter, 2026-09-05).
          // With a duplicate on disk the cause IS the install, so the finding says so and the fix
          // is the one the duplicate carries.
          {
            ...finding,
            cause: `${duplicateCause(input.root, duplicate)}; ${gap.missing.length} of ${at}'s ${gap.shipped} key(s) registered into the copy the CLI does not read`,
            fix: findings[0]?.fix ?? finding.fix,
            at,
          },
    );
  }
  let unregistered = gaps.reduce((sum, gap) => sum + gap.missing.length, 0);
  let locales = gaps.length;

  if (Object.keys(input.catalogs).length === 0) {
    const unresolved = unresolvedUsedKeys(input, app.locales.defaultLocale);
    if (unresolved.length > 0) {
      findings.push(findingFrom(catalogsNeverRegistered(app.locales.defaultLocale, unresolved)));
      unregistered += unresolved.length;
      locales += 1;
    }
  }

  // A key `defineAdmin` derives is spelled in no source file, so the source audit cannot see it.
  // Judged against the REGISTRY — the framework's base layer answers `admin.group.data` in `en` —
  // and only for a locale that registered: an unregistered one is already a finding above.
  const unregisteredSet = new Set(gaps.map((gap) => gap.locale));
  const adminKeys = await (input.adminKeys ?? mountedAdminKeys)();
  for (const locale of Object.keys(input.catalogs)
    .filter((tag) => !unregisteredSet.has(tag))
    .sort()) {
    const catalog = catalogFor(locale);
    const missing = unanswered(catalog, adminKeys);
    const absent = missing.filter((key) => !Object.hasOwn(catalog, key));
    const held = missing.filter((key) => Object.hasOwn(catalog, key));
    if (absent.length > 0) findings.push(adminKeysFinding(locale, absent, input.layout));
    if (held.length > 0)
      findings.push(placeholderFinding(input.root, locale, held, catalog, input.layout));
  }

  return {
    ok: findings.length === 0,
    // The load's own findings ride along ONLY when something is unregistered, and that condition is
    // the whole value: a module that would not import registers nothing, so "packages/i18n/src/
    // index.ts: SyntaxError" is the evidence for the gap above it. With every catalog registered, a
    // broken route file is not this command's business and reporting it would be noise on a pass.
    findings: findings.length === 0 ? findings : [...findings, ...app.findings],
    unregistered,
    locales,
    unregisteredLocales: gaps.map((gap) => gap.locale),
    registered: registeredLocales(),
    defaultLocale: app.locales.defaultLocale,
  };
}

/**
 * Keys the catalog does not define, or defines with a placeholder. Labels are never plurals.
 * Exported because `x i18n sync` writes exactly this set and `x i18n check` counts it: one rule.
 */
export const unanswered = (catalog: Catalog, keys: readonly string[]): readonly string[] =>
  keys.filter((key) => !Object.hasOwn(catalog, key) || isLoudMiss(catalog[key]));

/** The same, for a key a mounted admin derives (`adminCatalog`, `adminKeyLabel`). */
const ADMIN_KEYS_WRITTEN =
  'writes each key above: in the default locale the label x g resource --admin generates, a real string to keep or reword; in any other locale that label inside ⟦…⟧, to translate';

/**
 * `X_CATALOG_MISSING_KEYS` — the same fact, a catalog without keys it is asked for — with the
 * cause naming who asks. The fix stays the code's own, `x i18n sync <locale>`: it writes these keys
 * too (`cmd-i18n.ts`), nested. The hand edit this used to name was a dotted key, which
 * `loadCatalog` refuses as `X_CATALOG_INVALID`.
 */
function adminKeysFinding(
  locale: Locale,
  missing: readonly string[],
  layout: CatalogLayout | undefined,
): Finding {
  const path = catalogLocation(layout, locale);
  const shown = missing.slice(0, 12).map((key) => `"${key}"`);
  const more = missing.length > shown.length ? `, +${missing.length - shown.length} more` : '';
  return {
    ...missingKeysFinding(locale, missing, ADMIN_KEYS_WRITTEN, layout),
    cause: `${path} is missing ${missing.length} key(s) the mounted admin renders (defineAdmin derives them, so no source file names one): ${shown.join(', ')}${more}`,
    at: path,
  };
}

/**
 * `packages/i18n/src/index.ts` as text, or `undefined` where the app has no i18n package. Read
 * here and nowhere lower down: `@ultimat3/i18n` states that it never reads a file, and the CLI is
 * the half that knows what an app's directories are.
 */
async function indexSource(root: string): Promise<string | undefined> {
  const file = Bun.file(join(root, APP_CATALOGS_PATH));
  return (await file.exists()) ? file.text() : undefined;
}

/**
 * `X_CATALOG_UNREGISTERED` is one code over two causes, and until now it printed one fix for both.
 * `@ultimat3/i18n`'s is written for the app whose `defineCatalogs()` call is in a module nothing
 * imports — "move it into packages/i18n/src/index.ts (where `x new` puts it)". For a locale added
 * by `x i18n add` the call is ALREADY there and the locale is simply not in its `locales:` map, so
 * that instruction names an edit with nothing to perform: an agent following it verbatim changes
 * nothing, re-runs, and is red again, on the command whose whole job is adding a locale (#F4).
 *
 * The condition is narrow enough that the finding never has to be argued with — the index exists,
 * and the locale's tag appears nowhere in it — and the replacement is a command that performs the
 * registration rather than describing it.
 */
export function unregisteredFix(
  locale: string,
  index: string | undefined,
): { readonly fix?: string } {
  if (index === undefined) return {};
  // The index is GENERATED (`i18nIndex`), so the spellings that matter are the imports it writes
  // — `catalogs/<tag>.json`, or `catalogs/<tag>'` for a split locale's barrel. Matching a bare tag
  // instead would read `en` out of the word `key` and report a registered locale as unregistered,
  // which is the direction that costs trust.
  const dir = CATALOG_ROOT.split('/').pop() ?? 'catalogs';
  if (index.includes(`${dir}/${locale}.json`) || index.includes(`${dir}/${locale}'`)) return {};
  return {
    fix: `x i18n sync ${quoteArg(locale)}   # re-derives ${APP_CATALOGS_PATH} from the catalogs on disk`,
  };
}

/**
 * Both halves of one question — does every string this app renders resolve? — for a caller that
 * wants the verdict and not the table. `x verify`'s `i18n` step is that caller; `cmd-i18n.ts`
 * composes the same two pieces itself because it also renders per-locale rows.
 *
 * The locale parity joins them: a catalog can hold every key source uses and still be wrong in
 * the two ways only a comparison with the reference locale can see — a slot one side does not
 * have, and a string nobody translated.
 */
export async function catalogFindings(root: string): Promise<readonly Finding[]> {
  const { report, catalogs, extraction, ignoreUnused, layout } = await auditApp(root);
  const registration = await checkRegistration({
    root,
    catalogs,
    extraction,
    ignoreUnused,
    layout,
  });
  return [
    ...missingKeyFindings({
      root,
      report: withPlaceholdersMissing(report, catalogs),
      catalogs,
      layout,
      from: resolveDefaultLocale(registration.defaultLocale, catalogs),
    }),
    ...registration.findings,
    ...localeParityFindings(catalogs, layout),
    // The app is loaded by the audit above, so every `defineMail({ preview })` is registered.
    ...mailPreviewFindings(Object.keys(catalogs)),
  ];
}
