// `pwa.startUrl`, `pwa.scope` and `pwa.icons`: what an installed app opens, shows as its own, and is
// drawn with. A browser drops a member it cannot use without a word, so each mistake is refused here.

import { describe, expect, test } from 'bun:test';
import { type AppConfigInput, defineConfig } from './config';
import { isUltimateError } from './errors';

const COLORS = {
  light: { themeColor: '#1b1f3b', backgroundColor: '#ffffff' },
  dark: { themeColor: '#1b1f3b', backgroundColor: '#0b0d1a' },
} as const;

const define = (pwa: Record<string, unknown>) =>
  defineConfig({
    name: 'myapp',
    pwa: {
      enabled: true,
      name: 'My App',
      colors: COLORS,
      offline: { fallback: '/offline' },
      ...pwa,
    } as AppConfigInput['pwa'],
  });

const causeOf = (pwa: Record<string, unknown>): string => {
  try {
    define(pwa);
  } catch (error) {
    if (isUltimateError(error)) return error.cause;
    throw error;
  }
  return 'accepted';
};

const ICON = { src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png' };

describe('what an installed app opens', () => {
  test('a start page, a scope and icons are kept as written', () => {
    const icons = [ICON, { ...ICON, purpose: 'maskable' as const }];
    const { pwa } = define({ startUrl: '/deck?from=home', scope: '/deck', icons });
    expect(pwa).toMatchObject({ startUrl: '/deck?from=home', scope: '/deck', icons });
  });

  test("a scope's own query and fragment are no part of it, as a browser reads one", () => {
    expect(causeOf({ scope: '/deck?x=1#top', startUrl: '/deck/today' })).toBe('accepted');
  });

  test('a start page that is no path is one mistake, not two', () => {
    expect(causeOf({ scope: '/deck', startUrl: 7 })).not.toContain('pwa.scope');
  });

  test('with none of them the block is what it was', () => {
    const { pwa } = define({});
    expect([pwa.startUrl, pwa.scope, pwa.icons]).toEqual([undefined, undefined, undefined]);
  });

  test.each([
    [{ startUrl: 'deck' }, 'pwa.startUrl must be an absolute path'],
    [{ startUrl: '//evil.test/deck' }, 'pwa.startUrl must be an absolute path'],
    [{ scope: 7 }, 'pwa.scope must be an absolute path'],
    [{ scope: '/deck' }, 'pwa.startUrl must be under pwa.scope'],
    [{ scope: '/deck', startUrl: '/' }, 'pwa.startUrl must be under pwa.scope'],
    // Judged where a browser resolves it, and never by a method of a value that is no text.
    [{ scope: '/deck', startUrl: '/deck/../admin' }, 'pwa.startUrl must be under pwa.scope'],
    [{ scope: '/deck', startUrl: 7 }, 'pwa.startUrl must be an absolute path'],
    [{ scope: '/deck', startUrl: null }, 'pwa.startUrl must be an absolute path'],
    [{ icons: 'icon.png' }, 'pwa.icons must be a list'],
    [{ icons: [null] }, 'pwa.icons[0].src must be an absolute path'],
    [{ icons: [ICON, { ...ICON, src: 'icon.png' }] }, 'pwa.icons[1].src must be an absolute path'],
    [
      { icons: [{ ...ICON, src: '//evil.example/i.png' }] },
      'pwa.icons[0].src must be an absolute path',
    ],
    [{ icons: [{ ...ICON, sizes: 512 }] }, 'pwa.icons[0].sizes must be text like "512x512"'],
    [{ icons: [{ ...ICON, purpose: 'round' }] }, "pwa.icons[0].purpose must be 'any'"],
    [{ icons: [{ ...ICON, size: '512x512' }] }, 'pwa.icons[0].size'],
  ])('%j is refused, naming the key', (pwa, cause) => {
    expect(causeOf(pwa)).toContain(cause);
  });
});
