import { describe, expect, test } from 'bun:test';
import { directionOf, isRtl } from '@ultimat3/core';
import { resolveLocale } from './context';
import {
  assertSupportedLocale,
  isSupportedLocale,
  MAX_LANGUAGE_RANGES,
  negotiateLocale,
  normalizeLocale,
  parseAcceptLanguage,
  SUPPORTED_LOCALES,
} from './locales';

const supported = ['en', 'es', 'pt', 'de', 'ar', 'zh-hant', 'zh'] as const;

describe('normalizeLocale', () => {
  test('strips region and lowercases', () => {
    expect(normalizeLocale('pt-BR', supported)).toBe('pt');
    expect(normalizeLocale('ES', supported)).toBe('es');
    expect(normalizeLocale('de_AT', supported)).toBe('de');
  });

  test('keeps a supported script subtag before dropping to the primary tag', () => {
    expect(normalizeLocale('zh-Hant-TW', supported)).toBe('zh-hant');
    expect(normalizeLocale('zh-Hans-CN', supported)).toBe('zh');
  });

  test('a tag that spells no script reaches the locale registered under the script it implies', () => {
    const scripts = ['en', 'zh-Hans', 'zh-Hant'];
    expect(normalizeLocale('zh-CN', scripts)).toBe('zh-Hans');
    expect(normalizeLocale('zh_SG', scripts)).toBe('zh-Hans');
    expect(normalizeLocale('zh', scripts)).toBe('zh-Hans');
    expect(normalizeLocale('ZH-TW', scripts)).toBe('zh-Hant');
    expect(normalizeLocale('zh-HK', scripts)).toBe('zh-Hant');
    expect(normalizeLocale('zh-CN', ['en', 'zh_Hans'])).toBe('zh_Hans');
    // Two scripts of one language, by region: Serbia writes Cyrillic, Montenegro Latin.
    expect(normalizeLocale('sr-RS', ['en', 'sr-Latn', 'sr-Cyrl'])).toBe('sr-Cyrl');
    expect(normalizeLocale('sr-ME', ['en', 'sr-Latn', 'sr-Cyrl'])).toBe('sr-Latn');
    expect(negotiateLocale('zh-CN,zh;q=0.9,en;q=0.8', scripts)).toBe('zh-Hans');
  });

  test('the implied script comes last: an exact tag, a spelled script and the language win', () => {
    expect(normalizeLocale('zh-CN', ['en', 'zh-Hans', 'zh-CN'])).toBe('zh-CN');
    expect(normalizeLocale('zh-CN', ['en', 'zh-Hans', 'zh'])).toBe('zh');
    // Spelled Traditional is never answered with Simplified, nor Taiwan with it.
    expect(normalizeLocale('zh-Hant-CN', ['en', 'zh-Hans'])).toBe('en');
    expect(normalizeLocale('zh-TW', ['en', 'zh-Hans'])).toBe('en');
  });

  test('a tag Intl cannot parse, or has no script for, falls back and never throws', () => {
    for (const tag of ['zz', 'x-klingon', 'zh-toolongsubtag', 'zh--cn', '-', 'é', 'zh-CN\u0000']) {
      expect(normalizeLocale(tag, ['en', 'zh-Hans'])).toBe('en');
    }
  });

  test('falls back for unknown, empty and wildcard tags', () => {
    expect(normalizeLocale('kl-GL', supported)).toBe('en');
    expect(normalizeLocale(undefined, supported)).toBe('en');
    expect(normalizeLocale('*', supported)).toBe('en');
  });
});

describe('negotiateLocale', () => {
  test('honours q-values from a real Accept-Language header', () => {
    // Chrome-shaped header: the highest q wins even when it is not first.
    const header = 'fr-CH;q=0.4,en;q=0.5,de-DE;q=0.9,de;q=0.8,*;q=0.1';
    expect(negotiateLocale(header, supported)).toBe('de');
  });

  test('skips unsupported languages and picks the best supported one', () => {
    expect(negotiateLocale('kl,is;q=0.9,pt-BR;q=0.5', supported)).toBe('pt');
  });

  test('treats a bare wildcard as no preference', () => {
    expect(negotiateLocale('*', supported, 'es')).toBe('es');
    expect(negotiateLocale('', supported, 'es')).toBe('es');
  });

  test('drops q=0 ranges', () => {
    expect(parseAcceptLanguage('de;q=0,es;q=0.3').map((range) => range.tag)).toEqual(['es']);
    expect(negotiateLocale('de;q=0,es;q=0.3', supported)).toBe('es');
  });
});

describe('direction', () => {
  test('detects RTL by primary subtag', () => {
    expect(isRtl('ar')).toBe(true);
    expect(isRtl('he-IL')).toBe(true);
    expect(isRtl('fa')).toBe(true);
    expect(isRtl('en')).toBe(false);
    expect(directionOf('ur-PK')).toBe('rtl');
    expect(directionOf('de')).toBe('ltr');
  });
});

describe('assertSupportedLocale', () => {
  test('answers the NORMALIZED tag, not the one the caller passed', () => {
    expect(assertSupportedLocale('pt-BR', supported)).toBe('pt');
    expect(assertSupportedLocale('ES', supported)).toBe('es');
    expect(assertSupportedLocale('zh-Hant-TW', supported)).toBe('zh-hant');
  });

  test('an unsupported tag throws X_LOCALE_UNSUPPORTED instead of falling back to en', () => {
    // The whole difference from `normalizeLocale`: `en` is IN `supported`, so a shared fallback
    // would make every unknown tag look like a successful resolution.
    expect(normalizeLocale('kl-GL', supported)).toBe('en');
    expect(codeOf(() => assertSupportedLocale('kl-GL', supported))).toBe('X_LOCALE_UNSUPPORTED');
    expect(causeOf(() => assertSupportedLocale('kl-GL', supported))).toContain('kl-GL');
    // An empty tag is unsupported too — `normalizeLocale` returns the fallback for it.
    expect(codeOf(() => assertSupportedLocale('', supported))).toBe('X_LOCALE_UNSUPPORTED');
  });

  test('defaults to the shipped supported set when none is passed', () => {
    expect(assertSupportedLocale('de-DE')).toBe('de');
    expect(SUPPORTED_LOCALES).toContain('de');
    expect(codeOf(() => assertSupportedLocale('kl-GL'))).toBe('X_LOCALE_UNSUPPORTED');
  });
});

describe('isSupportedLocale', () => {
  test('is the same question without the throw', () => {
    expect(isSupportedLocale('pt-BR', supported)).toBe(true);
    expect(isSupportedLocale('zh-Hant-TW', supported)).toBe(true);
    expect(isSupportedLocale('kl-GL', supported)).toBe(false);
    expect(isSupportedLocale('', supported)).toBe(false);
    // Narrowing the set is what makes a previously-supported tag false.
    expect(isSupportedLocale('de', ['en'])).toBe(false);
    expect(isSupportedLocale('de-AT')).toBe(true);
  });
});

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return String((error as { code?: unknown }).code);
  }
  return 'no-throw';
}

function causeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return String((error as { cause?: unknown }).cause);
  }
  return 'no-throw';
}

describe('a registered tag spelled with a region', () => {
  // `pt-BR` registered, and every request tag lowercased then compared EXACTLY — so `pt-BR` in a
  // query, a cookie or a header never matched `pt-BR` and always fell back.
  const regional = ['en', 'pt-BR', 'zh-Hant'] as const;

  test('matches case-insensitively and answers the registered spelling', () => {
    expect(normalizeLocale('pt-br', regional)).toBe('pt-BR');
    expect(normalizeLocale('PT_BR', regional)).toBe('pt-BR');
    expect(normalizeLocale('zh-hant-TW', regional)).toBe('zh-Hant');
    expect(negotiateLocale('fr,pt-br;q=0.8', regional)).toBe('pt-BR');
  });

  test('query, header and cookie all resolve to it', () => {
    const overrides = { supported: [...regional], fallback: 'en' };
    for (const sources of [{ query: 'pt-br' }, { cookie: 'pt-br' }, { header: 'pt-br,en;q=0.5' }]) {
      expect(resolveLocale(sources, overrides).locale).toBe('pt-BR');
    }
  });
});

describe('parseAcceptLanguage and a q that is not a number', () => {
  test('a non-numeric q is 0 — the range is dropped, never promoted to full quality', () => {
    // `q=abc` failed the digits-only pattern, so the default of 1 stood and a malformed range
    // outranked every well-formed one after it.
    expect(parseAcceptLanguage('de;q=abc,es;q=0.3')).toEqual([{ tag: 'es', quality: 0.3 }]);
    expect(negotiateLocale('de;q=abc,es;q=0.3', supported)).toBe('es');
    for (const q of ['', 'NaN', '1.5.2', '.', '0x1', '-1', 'Infinity', '1e0']) {
      expect(parseAcceptLanguage(`de;q=${q},es;q=0.3`).map((range) => range.tag)).toEqual(['es']);
    }
  });

  test('a numeric q still ranks, and an absent q is still 1', () => {
    expect(parseAcceptLanguage('de;q=0.5, es;Q = 0.9 ,en').map((range) => range.tag)).toEqual([
      'en',
      'es',
      'de',
    ]);
    expect(parseAcceptLanguage('de;q=1.000;x=y')).toEqual([{ tag: 'de', quality: 1 }]);
  });
});

describe('a header longer than any browser sends', () => {
  test('is read for its first ranges, and costs no more than they do', () => {
    const hostile = 'qq,'.repeat(5_300);
    expect(parseAcceptLanguage(hostile)).toHaveLength(MAX_LANGUAGE_RANGES);
    // What a person asked for comes first in every real header, so it is still what answers.
    expect(negotiateLocale(`es-CO,es;q=0.9,${hostile}`, ['en', 'es'], 'en')).toBe('es');
    expect(negotiateLocale(`${hostile}es`, ['en', 'es'], 'en')).toBe('en');
  });
});
