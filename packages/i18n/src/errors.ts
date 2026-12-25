/**
 * The X_* error codes owned by @ultimat3/i18n.
 * Every throw carries a stable code, a cause, and a command that fixes it.
 */

import { registerErrorCodes, renderFixShellArg, UltimateError } from '@ultimat3/core/page';

export const I18N_ERROR_CODES = [
  'X_LOCALE_UNSUPPORTED',
  'X_CATALOG_MISSING_KEYS',
  'X_CATALOG_INVALID',
  'X_CATALOG_UNREGISTERED',
  'X_I18N_FAMILY_INCOMPLETE',
  'X_CATALOG_LAYOUT_MIXED',
  'X_CATALOG_KEY_DUPLICATE',
] as const;

export type I18nErrorCode = (typeof I18N_ERROR_CODES)[number];

export const I18N_ERROR_TITLES: Readonly<Record<I18nErrorCode, string>> = {
  X_LOCALE_UNSUPPORTED: 'locale is not in the supported set',
  X_CATALOG_MISSING_KEYS: 'a catalog is missing keys used in source',
  X_CATALOG_INVALID: 'a catalog entry is malformed',
  X_CATALOG_UNREGISTERED: 'a shipped catalog never reached the runtime registry',
  X_I18N_FAMILY_INCOMPLETE: 'a select or ordinal family has no _other',
  X_CATALOG_LAYOUT_MIXED: 'a locale ships both a catalog file and a catalog directory',
  X_CATALOG_KEY_DUPLICATE: 'a catalog key is defined in two files of one locale',
};

// Titles must be registered for format() to render the contract's first line. Every code above is
// owned here and none is borrowed, so the call is unconditional: a second package claiming one has
// to fail as X_ERROR_CODE_DUPLICATE, not quietly keep whichever title was registered first.
registerErrorCodes(
  Object.fromEntries(Object.entries(I18N_ERROR_TITLES).map(([code, title]) => [code, { title }])),
  { owner: 'framework' },
);

export class I18nError extends UltimateError {
  constructor(init: { code: I18nErrorCode; cause: string; fix: string }) {
    super({
      code: init.code,
      cause: init.cause,
      fix: init.fix,
    });
  }
}

export function localeUnsupported(tag: string, supported: readonly string[]): I18nError {
  return new I18nError({
    code: 'X_LOCALE_UNSUPPORTED',
    cause: `locale "${tag}" is not in the supported set [${supported.join(', ')}]`,
    fix: `x i18n add ${renderFixShellArg(normalizeForFix(tag), '<locale>')}`,
  });
}

/**
 * A locale's catalog as a cause names it when the caller says nothing more: the flat file. A split
 * locale (`catalogs/<locale>/`, one file per namespace) is named by the CLI, the half that reads
 * the disk — this package never does.
 */
const catalogFileOfLocale = (locale: string): string => `packages/i18n/catalogs/${locale}.json`;

/**
 * `fix` must name the locale file and the exact keys — an agent reading this
 * error should not have to diff two catalogs to learn what to write.
 */
export function catalogMissingKeys(
  locale: string,
  keys: readonly string[],
  file: string = catalogFileOfLocale(locale),
): I18nError {
  const shown = keys.slice(0, 12);
  const suffix = keys.length > shown.length ? `, +${keys.length - shown.length} more` : '';
  return new I18nError({
    code: 'X_CATALOG_MISSING_KEYS',
    cause: `${file} is missing ${keys.length} key(s) source names or the reference locale defines: ${shown.join(', ')}${suffix}`,
    fix: `x i18n sync ${renderFixShellArg(locale, '<locale>')}   # writes each key above as a placeholder to replace with the real string: ⟦key⟧ in the default locale, ⟦the default locale’s string⟧ in any other`,
  });
}

/** A select or ordinal family with no `_other`: a value it does not name renders `⟦key⟧`. */
export function familyIncomplete(
  locale: string,
  owed: readonly string[],
  file: string = catalogFileOfLocale(locale),
): I18nError {
  return new I18nError({
    code: 'X_I18N_FAMILY_INCOMPLETE',
    cause: `${file} defines a select or ordinal family with no _other, so a value it does not name renders the loud miss: ${shownKeys(owed)}`,
    fix: `x i18n check --json   # then add each key named here (${owed[0] ?? '<key>_select_other'}) to ${file}`,
  });
}

/**
 * The keys, capped and comma-joined. Shared by both factories below because a `fix:` an agent can
 * act on has to name keys, and a 300-key catalog rendered whole is a cause nobody reads.
 */
function shownKeys(keys: readonly string[]): string {
  const shown = keys.slice(0, 8);
  const suffix = keys.length > shown.length ? `, +${keys.length - shown.length} more` : '';
  return `${shown.join(', ')}${suffix}`;
}

/**
 * The fix is an EDIT, not a command, because no command can wire an import: registration is a side
 * effect of importing the module that calls `defineCatalogs()`, and the boot loads app modules by
 * scanning `packages/<pkg>/src` and `apps/<app>/{site,app,api,shared}` — a catalog module outside
 * that tree is never imported, and `x verify` stays green while every string renders a loud miss.
 */
const REGISTRATION_FIX =
  'move the defineCatalogs() call into packages/i18n/src/index.ts (where `x new` puts it, inside the boot scan) and read strings through its useT(), never `t` from @ultimat3/i18n; then re-run: x i18n check --json';

/**
 * A catalog the app ships that the running app cannot answer from. Issue #249: the file was on
 * disk, its keys were used in source, `x i18n check` and `x verify` were both green, and every
 * page rendered `⟦key⟧` because nothing had imported the module that registers it.
 */
export function catalogUnregistered(input: {
  locale: string;
  shipped: number;
  missing: readonly string[];
  /** Where the locale's catalog lives on disk; the flat file when not named. */
  file?: string;
}): I18nError {
  return new I18nError({
    code: 'X_CATALOG_UNREGISTERED',
    cause: `${input.file ?? catalogFileOfLocale(input.locale)} defines ${input.shipped} key(s) and ${input.missing.length} of them are not in the runtime registry after the app's own modules loaded: ${shownKeys(input.missing)} — each renders \u27e6key\u27e7`,
    fix: REGISTRATION_FIX,
  });
}

/**
 * The same failure with nothing on disk to name: source calls `t()` and no catalog anywhere
 * answers. Distinct cause, same code and same fix — an audit that compared a missing file against
 * a missing catalog reported "no gaps", which is the vacuous green this code exists to refuse.
 */
export function catalogsNeverRegistered(locale: string, unresolved: readonly string[]): I18nError {
  return new I18nError({
    code: 'X_CATALOG_UNREGISTERED',
    cause: `no catalog is registered for "${locale}" and ${unresolved.length} key(s) used in source resolve to nothing: ${shownKeys(unresolved)} — each renders \u27e6key\u27e7`,
    fix: `x i18n add ${renderFixShellArg(locale, '<locale>')}   # then ${REGISTRATION_FIX}`.trim(),
  });
}

/** One segment of a catalog key — `catalog.ts`'s rule, restated here because it shapes the fix. */
const SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * A dotted key (`"admin.posts.title": "…"`) is the one malformed entry with a mechanical repair:
 * every key is NAMED dotted (`X_CATALOG_MISSING_KEYS` lists them so), and the file holds it nested.
 * The fix is that nesting, pasteable JSON; `x i18n check --json` — the command that refused it —
 * stays the fix only where nesting cannot help.
 */
function nestedFix(path: string): string | undefined {
  const segments = path.split('.');
  if (segments.length < 2 || !segments.every((segment) => SEGMENT.test(segment))) return undefined;
  const shape = segments.reduceRight<string>(
    (inner, segment) => `{ ${JSON.stringify(segment)}: ${inner} }`,
    '"<the string>"',
  );
  return `${shape}   # in place of the dotted key "${path}" — a dot is not a key segment; x i18n sync <locale> writes every key it adds this way`;
}

export function catalogInvalid(path: string, cause: string): I18nError {
  return new I18nError({
    code: 'X_CATALOG_INVALID',
    cause: `catalog entry "${path}": ${cause}`,
    fix: (cause.startsWith('key segments') ? nestedFix(path) : undefined) ?? 'x i18n check --json',
  });
}

function normalizeForFix(tag: string): string {
  const primary = tag.split('-')[0] ?? tag;
  return primary.toLowerCase().replace(/[^a-z]/g, '') || 'xx';
}

/**
 * A locale held as both `catalogs/<locale>.json` and `catalogs/<locale>/`. Refused rather than
 * merged: the index imports ONE of them, so the other is strings on disk that no page renders, and
 * which one won would depend on a line nobody reads. `x i18n split` is the repair — it moves the
 * flat file's keys into the directory, refusing any key both hold.
 */
export function catalogLayoutMixed(locale: string): I18nError {
  return new I18nError({
    code: 'X_CATALOG_LAYOUT_MIXED',
    cause: `locale "${locale}" has both packages/i18n/catalogs/${locale}.json and packages/i18n/catalogs/${locale}/ — a locale is one file or one directory of namespace files, never both, so one of them is strings no page renders`,
    fix: `x i18n split ${renderFixShellArg(locale, '<locale>')}   # moves every key of the .json file into its namespace file in the directory and deletes the file; a key both hold is refused`,
  });
}

/**
 * One key from two files of a split locale — the same key twice, or a leaf in one file that the
 * other nests under (`site.home` in `site.json`, `site/home.json` beside it). The index merges the
 * files into one object, so the loser vanishes without a word: refused here, naming both files.
 */
export function catalogKeyDuplicate(key: string, files: readonly [string, string]): I18nError {
  const [first, second] = files;
  return new I18nError({
    code: 'X_CATALOG_KEY_DUPLICATE',
    cause: `catalog key "${key}" is defined by both ${first} and ${second}, so the app ships whichever its index merges last and the other wording is never rendered`,
    fix: `grep -n ${renderFixShellArg(key.split('.').pop() ?? key, '<leaf>')} ${renderFixShellArg(first, '<file>')} ${renderFixShellArg(second, '<file>')}   # delete "${key}" from one of the two, keeping the wording that ships; then: x i18n check --json`,
  });
}
