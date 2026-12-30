// The manifest members an app declares beyond `name` and `colors`, spelled for ONE locale: its
// `lang`, its `start_url`, its text and its shortcut URLs. `pwa-artifacts.ts` builds one manifest per
// routed locale from this; the `pwa` block is read structurally, for `colorsOf`'s reason there.

import { isJsonObject, localeSegment, localizePath } from '@ultimat3/core';
import type { AppLocaleSet } from '@ultimat3/i18n/app-catalogs';
import type {
  ManifestIcon,
  ManifestScreenshot,
  ManifestShortcut,
  WebManifestInput,
} from '@ultimat3/pwa';

/** The app's locales as its catalogs declare them (`defineCatalogs`), default first. */
export interface AppLocales {
  readonly routed: readonly string[];
  readonly fallback: string;
}

const strings = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

/**
 * The manifests' locales, off `appLocaleSet`'s answer (`@ultimat3/i18n/app-catalogs`) — an app
 * with no catalogs is `UNDECLARED_LOCALES`, the framework default alone. The manifest's `lang` was
 * the generator's hardcoded `'en'` for an `es-co` app (one adopter, 22.3.2). Deduplicated by URL
 * segment, the unit a locale prefix is spelled in.
 */
export function appLocales(set: AppLocaleSet): AppLocales {
  const fallback = set.defaultLocale;
  const others = set.locales.filter((locale) => localeSegment(locale) !== localeSegment(fallback));
  return { routed: [fallback, ...others], fallback };
}

/** `path` as `locale` spells it — `/en/panel` — by core's one arithmetic, the one `http` routes. */
export const spellIn = (path: string, locale: string, locales: AppLocales): string =>
  localizePath(path, locale, locales.routed, locales.fallback);

/**
 * `PwaText`: a string is every locale's; a record answers `locale`, then the default locale. A
 * value that is neither — or a record naming neither — is absent, never `'undefined'`.
 */
function textIn(value: unknown, locale: string, locales: AppLocales): string | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (!isJsonObject(value)) return undefined;
  for (const key of [locale, locales.fallback]) {
    const entry = value[key];
    if (typeof entry === 'string' && entry.trim() !== '') return entry;
  }
  return undefined;
}

const PURPOSES = new Set(['any', 'maskable', 'monochrome']);

/** Icons as a config block lists them: the app's own, or a shortcut's. */
export function iconsOf(value: unknown): readonly ManifestIcon[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((icon): readonly ManifestIcon[] => {
    if (!isJsonObject(icon)) return [];
    const { src, sizes, type, purpose } = icon;
    if (typeof src !== 'string' || typeof sizes !== 'string' || typeof type !== 'string') return [];
    return [
      {
        src,
        sizes,
        type,
        ...(typeof purpose === 'string' && PURPOSES.has(purpose)
          ? { purpose: purpose as NonNullable<ManifestIcon['purpose']> }
          : {}),
      },
    ];
  });
}

function shortcutsIn(value: unknown, locale: string, locales: AppLocales): ManifestShortcut[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((shortcut): ManifestShortcut[] => {
    if (!isJsonObject(shortcut) || typeof shortcut['url'] !== 'string') return [];
    const name = textIn(shortcut['name'], locale, locales);
    if (name === undefined) return [];
    const shortName = textIn(shortcut['shortName'], locale, locales);
    const description = textIn(shortcut['description'], locale, locales);
    const icons = iconsOf(shortcut['icons']);
    return [
      {
        name,
        ...(shortName === undefined ? {} : { short_name: shortName }),
        ...(description === undefined ? {} : { description }),
        url: spellIn(shortcut['url'], locale, locales),
        ...(icons.length === 0 ? {} : { icons }),
      },
    ];
  });
}

function screenshotsIn(value: unknown, locale: string, locales: AppLocales): ManifestScreenshot[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((shot): ManifestScreenshot[] => {
    if (!isJsonObject(shot)) return [];
    const src = textIn(shot['src'], locale, locales);
    const { sizes, type, formFactor } = shot;
    if (src === undefined || typeof sizes !== 'string' || typeof type !== 'string') return [];
    const label = textIn(shot['label'], locale, locales);
    return [
      {
        src,
        sizes,
        type,
        ...(formFactor === 'narrow' || formFactor === 'wide' ? { form_factor: formFactor } : {}),
        ...(label === undefined ? {} : { label }),
      },
    ];
  });
}

/** Core refused every other shape at boot (`manifestIssues`); this is the type's answer. */
const pathOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.startsWith('/') ? value : undefined;

type LocaleMembers = Pick<
  WebManifestInput,
  'lang' | 'id' | 'startUrl' | 'scope' | 'description' | 'categories' | 'shortcuts' | 'screenshots'
>;

/**
 * Everything one locale's manifest says beyond name, colours and icons. `id` is the SAME in every
 * locale, `/` unless the app names one and whatever its `scope` is, so a browser sees one app
 * installed from either language rather than two; `start_url` is that locale's home, or its spelling of `pwa.startUrl`.
 */
export function localeMembers(
  pwa: Record<string, unknown>,
  locale: string,
  locales: AppLocales,
): LocaleMembers {
  const description = textIn(pwa['description'], locale, locales);
  const categories = strings(pwa['categories']);
  const shortcuts = shortcutsIn(pwa['shortcuts'], locale, locales);
  const screenshots = screenshotsIn(pwa['screenshots'], locale, locales);
  const id = pwa['id'];
  const scope = pathOf(pwa['scope']);
  return {
    lang: locale,
    id: typeof id === 'string' && id.startsWith('/') ? id : '/',
    startUrl: spellIn(pathOf(pwa['startUrl']) ?? '/', locale, locales),
    ...(scope === undefined ? {} : { scope: spellIn(scope, locale, locales) }),
    ...(description === undefined ? {} : { description }),
    ...(categories.length === 0 ? {} : { categories }),
    ...(shortcuts.length === 0 ? {} : { shortcuts }),
    ...(screenshots.length === 0 ? {} : { screenshots }),
  };
}
