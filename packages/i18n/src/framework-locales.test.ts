// The framework's own strings in every locale it ships: each catalog answers every `en` key with
// the same placeholders, and an app's catalog in that language — any spelling of it — stands on
// it, its own strings on top. A shipped language the app never registered stays out of the app.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DEFAULT_LOCALE } from '@ultimat3/core';
import { flattenCatalog } from './catalog';
import {
  holdBaseCatalogs,
  registerBaseCatalog,
  registerCatalog,
  registeredLocales,
  translatorFor,
} from './context';
import { FRAMEWORK_CATALOG, FRAMEWORK_CATALOGS } from './framework';
import { isMiss } from './translator';

// A base layer registered here is dropped with the app's catalogs: `resetCatalogs` keeps those by
// design, and every later file of the process would have stood on a fixture's strings.
let restoreBase: () => void;
beforeEach(() => {
  restoreBase = holdBaseCatalogs();
});
afterEach(() => restoreBase());

const SHIPPED = Object.keys(FRAMEWORK_CATALOGS).filter((locale) => locale !== DEFAULT_LOCALE);
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other|plural)$/;
const placeholders = (template: string): string[] =>
  [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? '').sort();

describe('every shipped locale is complete', () => {
  test('ships ro, es and pt-BR beside en', () => {
    expect(Object.keys(FRAMEWORK_CATALOGS).sort()).toEqual(['en', 'es', 'pt-BR', 'ro']);
  });

  for (const locale of SHIPPED) {
    const catalog = FRAMEWORK_CATALOGS[locale] ?? {};

    test(`${locale} answers every en key, with a real string`, () => {
      const missing = Object.keys(FRAMEWORK_CATALOG).filter(
        (key) => !Object.hasOwn(catalog, key) || (catalog[key] ?? '').trim() === '',
      );
      expect(missing).toEqual([]);
    });

    test(`${locale} adds no key en lacks, except a plural form of an en plural`, () => {
      const stems = new Set(
        Object.keys(FRAMEWORK_CATALOG)
          .filter((key) => key.endsWith('_plural'))
          .map((key) => key.replace(PLURAL_SUFFIX, '')),
      );
      const extra = Object.keys(catalog).filter(
        (key) =>
          !Object.hasOwn(FRAMEWORK_CATALOG, key) && !stems.has(key.replace(PLURAL_SUFFIX, '')),
      );
      expect(extra).toEqual([]);
    });

    test(`${locale} keeps every placeholder its en string has, and invents none`, () => {
      const drift = Object.entries(catalog).flatMap(([key, template]) => {
        const source = FRAMEWORK_CATALOG[key] ?? FRAMEWORK_CATALOG[key.replace(PLURAL_SUFFIX, '')];
        const want = placeholders(source ?? '');
        const got = placeholders(template);
        return want.join(',') === got.join(',') ? [] : [`${key}: ${got} != ${want}`];
      });
      expect(drift).toEqual([]);
    });
  }
});

describe("an app's locale picks the shipped strings up", () => {
  test('a ro app renders the design system in Romanian, its own strings on top', () => {
    registerCatalog('ro', flattenCatalog({ ui: { close: 'Închide fereastra' }, app: { a: 'A' } }));
    const t = translatorFor('ro');
    expect(t('ui.dismiss')).toBe('Închide');
    expect(t('ui.close')).toBe('Închide fereastra');
    expect(t('app.a')).toBe('A');
  });

  test('pt-br stands on pt-BR, and es-MX on es', () => {
    registerCatalog('pt-br', flattenCatalog({ app: { a: 'A' } }));
    registerCatalog('es-MX', flattenCatalog({ app: { a: 'A' } }));
    expect(translatorFor('pt-br')('ui.dismiss')).toBe('Dispensar');
    expect(translatorFor('es-MX')('ui.dismiss')).toBe('Descartar');
  });

  test.each([
    ['pt', 'Dispensar'],
    ['pt-PT', 'Dispensar'],
    ['pt-AO', 'Dispensar'],
    ['es-MX', 'Descartar'],
    ['ro-MD', 'Închide'],
    ['en-GB', 'Dismiss'],
  ])('%s stands on the shipped catalog of its language', (locale, dismiss) => {
    registerCatalog(locale, flattenCatalog({ app: { a: 'A' } }));
    expect(translatorFor(locale)('ui.dismiss')).toBe(dismiss);
    expect(translatorFor(locale)('app.a')).toBe('A');
  });

  test("an app's own string wins in a regional locale too, and stays in the locale it was written for", () => {
    registerCatalog('pt', flattenCatalog({ ui: { dismiss: 'Fechar' }, app: { a: 'A' } }));
    registerCatalog('pt-PT', flattenCatalog({ app: { b: 'B' } }));
    expect(translatorFor('pt')('ui.dismiss')).toBe('Fechar');
    // The framework's layer reaches `pt-PT`; the APP's `pt` does not, so a gap in it still shows.
    expect(translatorFor('pt-PT')('ui.dismiss')).toBe('Dispensar');
    expect(isMiss(translatorFor('pt-PT')('app.a'))).toBe(true);
  });

  test('a language the framework does not ship still misses out loud', () => {
    // `gl` is the nearest language to Portuguese there is, and it is not Portuguese.
    registerCatalog('gl', flattenCatalog({ app: { a: 'A' } }));
    expect(isMiss(translatorFor('gl')('ui.dismiss'))).toBe(true);
  });

  test('two scripts of one language never stand on each other, spelled or implied', () => {
    registerBaseCatalog('zh-Hans', flattenCatalog({ scriptTest: { a: '关闭' } }));
    registerBaseCatalog('sr', flattenCatalog({ scriptTest: { a: 'Затвори' } }));
    const shown = (locale: string): string => {
      registerCatalog(locale, flattenCatalog({ app: { a: 'A' } }));
      return translatorFor(locale)('scriptTest.a');
    };
    expect(['zh', 'zh-CN', 'zh-Hans-SG'].map(shown)).toEqual(['关闭', '关闭', '关闭']);
    expect(['zh-Hant', 'zh-TW', 'zh-HK'].map(shown).every(isMiss)).toBe(true);
    // `sr` is Cyrillic and Montenegro's Serbian is Latin: the bare language is no exception.
    expect(shown('sr-RS')).toBe('Затвори');
    expect(['sr-Latn', 'sr-ME'].map(shown).every(isMiss)).toBe(true);
  });

  test('the nearest tag wins where the framework ships several of one language', () => {
    // The other region comes last, so only its rank keeps it under the language's own.
    registerBaseCatalog('sq', flattenCatalog({ nearTest: { a: 'sq', d: 'sq' } }));
    registerBaseCatalog('sq-AL', flattenCatalog({ nearTest: { a: 'al', b: 'al' } }));
    registerBaseCatalog(
      'sq-XK',
      flattenCatalog({ nearTest: { a: 'xk', b: 'xk', c: 'xk', d: 'xk' } }),
    );
    registerCatalog('sq-AL', flattenCatalog({ app: { a: 'A' } }));
    const t = translatorFor('sq-AL');
    expect(['a', 'b', 'c', 'd'].map((key) => t(`nearTest.${key}`))).toEqual([
      'al',
      'al',
      'xk',
      'sq',
    ]);
  });

  test.each([
    // An extension says how a number is written, not whose words these are.
    ['pt-PT-u-nu-latn', ['pt-PT', 'pt-AO'], 'pt-PT'],
    ['pt-PT-u-nu-latn', ['pt-PT-u-nu-latn', 'pt-PT'], 'pt-PT-u-nu-latn'],
    ['pt-Latn-PT', ['pt-PT', 'pt', 'pt-AO'], 'pt-PT'],
    ['pt-PT', ['pt-Latn-PT', 'pt', 'pt-AO'], 'pt-Latn-PT'],
    ['zh-Hans-SG', ['zh-Hans', 'zh'], 'zh-Hans'],
    ['zh-Hans-SG', ['zh-Hans', 'zh-Hans-CN'], 'zh-Hans'],
    ['zh-Hans-SG', ['zh-SG', 'zh-Hans'], 'zh-SG'],
    ['zh-SG', ['zh-Hans', 'zh-CN'], 'zh-Hans'],
    ['ca-ES', ['ca', 'ca-valencia'], 'ca'],
    // A variant is asked for by name: it outlives the region that is dropped.
    ['ca-ES-valencia', ['ca-valencia', 'ca'], 'ca-valencia'],
    ['ca-ES-valencia', ['ca-valencia', 'ca-ES'], 'ca-valencia'],
    ['ca-ES-valencia', ['ca-ES-valencia', 'ca-valencia'], 'ca-ES-valencia'],
    ['ca-ES-valencia', ['ca-Latn-ES-valencia', 'ca-valencia'], 'ca-Latn-ES-valencia'],
    ['ca-Latn-ES-valencia', ['ca-valencia', 'ca-ES'], 'ca-valencia'],
    ['ca-ES-valencia', ['ca-Latn-valencia', 'ca-ES'], 'ca-Latn-valencia'],
  ])('%s takes the nearest of %j, whichever came last', (locale, layers, nearest) => {
    for (const order of [layers, layers.toReversed()]) {
      const restore = holdBaseCatalogs();
      try {
        for (const layer of order) {
          registerBaseCatalog(layer, flattenCatalog({ rankTest: { a: layer } }));
        }
        registerCatalog(locale, flattenCatalog({ app: { a: 'A' } }));
        expect(translatorFor(locale)('rankTest.a')).toBe(nearest);
      } finally {
        restore();
      }
    }
  });

  test('a tag that names no language stands on none: the English of a US one is a guess', () => {
    for (const locale of ['und-Latn-US', 'und']) {
      registerCatalog(locale, {});
      expect(isMiss(translatorFor(locale)('ui.dismiss'))).toBe(true);
    }
  });

  test('a base layer that arrives late is ranked as if it had come first', () => {
    registerCatalog('pt-PT', flattenCatalog({ ui: { close: 'A minha' }, app: { a: 'A' } }));
    expect(translatorFor('pt-PT')('ui.dismiss')).toBe('Dispensar');
    registerBaseCatalog('pt-PT', flattenCatalog({ ui: { dismiss: 'Ignorar', close: 'Fechar' } }));
    expect(translatorFor('pt-PT')('ui.dismiss')).toBe('Ignorar');
    // Under the app's own string, whenever it came.
    expect(translatorFor('pt-PT')('ui.close')).toBe('A minha');
    registerCatalog('pt-PT', flattenCatalog({ app: { b: 'B' } }));
    expect(
      ['ui.dismiss', 'ui.close', 'app.a', 'app.b'].map((key) => translatorFor('pt-PT')(key)),
    ).toEqual(['Ignorar', 'A minha', 'A', 'B']);
    // A farther tag never displaces a nearer one, in either order.
    registerBaseCatalog('pt-AO', flattenCatalog({ ui: { dismiss: 'Angola' } }));
    expect(translatorFor('pt-PT')('ui.dismiss')).toBe('Ignorar');
  });

  test('a held base is put back whole: a layer added since is gone, a shipped one is as it was', () => {
    const restore = holdBaseCatalogs();
    registerBaseCatalog('gl', flattenCatalog({ ui: { dismiss: 'Pechar' } }));
    registerBaseCatalog('ro', flattenCatalog({ ui: { dismiss: 'x' } }));
    restore();
    registerCatalog('gl', flattenCatalog({ app: { a: 'A' } }));
    registerCatalog('ro', flattenCatalog({ app: { a: 'A' } }));
    expect(isMiss(translatorFor('gl')('ui.dismiss'))).toBe(true);
    expect(translatorFor('ro')('ui.dismiss')).toBe('Închide');
  });

  test('Romanian plurals take few and the "de" form', () => {
    registerCatalog('ro', flattenCatalog({ app: { a: 'A' } }));
    const t = translatorFor('ro');
    expect(t('pagination.result', { count: 1 })).toBe('1 rezultat');
    expect(t('pagination.result', { count: 3 })).toBe('3 rezultate');
    expect(t('pagination.result', { count: 20 })).toBe('20 de rezultate');
  });

  test('a shipped language the app never registered is not one the app serves', () => {
    expect(registeredLocales()).toEqual([DEFAULT_LOCALE]);
    expect(isMiss(translatorFor('ro')('ui.dismiss'))).toBe(true);
  });
});
