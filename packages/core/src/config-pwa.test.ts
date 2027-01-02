// The `pwa` block alone: what `enabled: true` makes required, and how a partial `offline` block
// merges. Split out of `config.test.ts` at the 500-line ceiling — `config-pwa.ts` is its own module
// for the same reason, and `enabled` turning four other requirements on is one subject.

import { describe, expect, test } from 'bun:test';
import { type AppConfig, defineConfig } from './config';
import { isSameOriginPath, PWA_COLOR_KEYS, PWA_SCHEMES } from './config-pwa';
import { isUltimateError, type UltimateError } from './errors';

describe('defineConfig · the pwa block an install can be built from', () => {
  const COLORS = {
    light: { themeColor: '#1b1f3b', backgroundColor: '#ffffff' },
    dark: { themeColor: '#1b1f3b', backgroundColor: '#0b0d1a' },
  } as const;

  const causeOf = (build: () => AppConfig): string => {
    try {
      build();
    } catch (error) {
      if (isUltimateError(error)) return (error as UltimateError).cause;
      throw error;
    }
    return expect.unreachable('the config was accepted');
  };

  test('a disabled block needs neither, and resolves to no colours at all', () => {
    const config = defineConfig({ name: 'myapp' });
    expect(config.pwa.enabled).toBe(false);
    expect(config.pwa.name).toBe('');
    // Never a colour the framework picked: an install splash in an unchosen colour is a wrong
    // -looking app that boots, which is worse than a boot naming the four values it needs.
    expect(config.pwa.colors).toBeUndefined();
  });

  test('enabled with no name is refused, and the fix carries the whole block', () => {
    let fix = '';
    try {
      defineConfig({ name: 'myapp', pwa: { enabled: true, colors: COLORS } });
      expect.unreachable('an installable app with no title was accepted');
    } catch (error) {
      if (!isUltimateError(error)) throw error;
      expect(error.cause).toContain('pwa.name is required');
      fix = (error as UltimateError).fix;
    }
    // Axiom 4: the remedy is the complete block plus the opt-out, because `enabled` is the one key
    // that turns four other requirements on.
    expect(fix).toContain("name: 'My App'");
    expect(fix).toContain('themeColor');
    expect(fix).toContain('pwa.enabled: false');
  });

  // An untyped `app.config.ts` is what this validator is FOR, so `null` has to reach the refusal
  // rather than `null[scheme]`: a native TypeError out of the function whose job is producing an
  // instruction is the one failure it must not have. `false`/a string take the same branch.
  test.each([null, false, 'themeColor: #fff', 7])(
    'pwa.colors set to %p is refused with an instruction, never a TypeError',
    (colors) => {
      const cause = causeOf(() =>
        defineConfig({
          name: 'myapp',
          // The cast IS the case: this validator's inputs come from a JS file nothing typechecked.
          pwa: { enabled: true, name: 'My App', colors: colors as never },
        }),
      );
      expect(cause).toContain('pwa.colors is required');
    },
  );

  test('enabled with no colours is refused', () => {
    expect(
      causeOf(() => defineConfig({ name: 'myapp', pwa: { enabled: true, name: 'My App' } })),
    ).toContain('pwa.colors is required');
  });

  // Per scheme and per key, because a manifest with a blank `theme_color` is a manifest a browser
  // accepts and paints wrong — there is no downstream check that can fail on it.
  test.each([
    ['light', 'themeColor'],
    ['light', 'backgroundColor'],
    ['dark', 'themeColor'],
    ['dark', 'backgroundColor'],
  ] as const)('a blank %s.%s is refused', (scheme, key) => {
    const colors = { ...COLORS, [scheme]: { ...COLORS[scheme], [key]: '   ' } };
    const cause = causeOf(() =>
      defineConfig({ name: 'myapp', pwa: { enabled: true, name: 'My App', colors } }),
    );
    expect(cause).toContain(`pwa.colors.${scheme}.${key} must be a CSS colour`);
  });

  // The pwa remedy must not ride on somebody else's finding: an app with a bad role and a
  // perfectly good pwa block would otherwise be told to rewrite its install colours.
  test('an unrelated finding does not attract the install fix', () => {
    try {
      defineConfig({ name: 'myapp', roles: ['websrv' as never] });
      expect.unreachable('a bad role was accepted');
    } catch (error) {
      if (!isUltimateError(error)) throw error;
      expect((error as UltimateError).fix).not.toContain('themeColor');
    }
  });

  test('a complete block is accepted and kept verbatim', () => {
    const config = defineConfig({
      name: 'myapp',
      pwa: { enabled: true, offline: { fallback: '/offline' }, name: 'My App', colors: COLORS },
    });
    expect(config.pwa.name).toBe('My App');
    expect(config.pwa.colors).toEqual(COLORS);
    expect(config.pwa.offline.fallback).toBe('/offline');
  });

  test('the install sheet members are kept verbatim: id, description, categories, shortcuts, screenshots', () => {
    const members = {
      id: '/',
      description: { 'es-co': 'Notificaciones electrónicas', en: 'Electronic notices' },
      categories: ['business', 'productivity'],
      shortcuts: [{ name: { 'es-co': 'Panel', en: 'Dashboard' }, url: '/panel' }],
      screenshots: [
        { src: '/assets/home-wide.png', sizes: '1280x800', type: 'image/png', formFactor: 'wide' },
      ],
    } as const;
    const config = defineConfig({
      name: 'myapp',
      pwa: {
        enabled: true,
        offline: { fallback: '/offline' },
        name: 'My App',
        colors: COLORS,
        ...members,
      },
    });
    expect(config.pwa).toMatchObject(members);
  });

  test('a relative path in a manifest member is refused, since a browser drops it in silence', () => {
    const cause = causeOf(() =>
      defineConfig({
        name: 'myapp',
        pwa: {
          enabled: true,
          offline: { fallback: '/offline' },
          name: 'My App',
          colors: COLORS,
          id: 'app',
          shortcuts: [{ name: 'Panel', url: 'panel' }],
          screenshots: [{ src: { en: 'shot.png' }, sizes: '1x1', type: 'image/png' }],
        },
      }),
    );
    expect(cause).toContain('pwa.id must be an absolute path');
    expect(cause).toContain('pwa.shortcuts[0].url must be an absolute path');
    expect(cause).toContain('pwa.screenshots[0].src must be an absolute path');
  });

  test('personalPages is never or last-member, and nothing else', () => {
    const cause = causeOf(() =>
      defineConfig({
        name: 'myapp',
        pwa: {
          enabled: true,
          offline: { fallback: '/offline', personalPages: 'always' as never },
          name: 'My App',
          colors: COLORS,
        },
      }),
    );
    expect(cause).toContain("pwa.offline.personalPages must be 'never' or 'last-member'");
  });

  test('a partial offline block keeps the defaults beside it, one level down', () => {
    // `section` applies a patch ONE level deep, so a flat `Input<PwaConfig>` would have replaced
    // the whole block — leaving `image`, `font` and `neverCache` absent at run time while the type
    // said they were there. `PwaConfigInput` nests `offline` for exactly this.
    const config = defineConfig({
      name: 'myapp',
      pwa: { enabled: true, offline: { fallback: '/offline' }, name: 'My App', colors: COLORS },
    });
    expect(config.pwa.offline).toEqual({
      fallback: '/offline',
      image: null,
      font: null,
      neverCache: [],
      personalPages: 'never',
    });
  });

  test.each([
    undefined,
    null,
    '',
    'offline',
    7,
    '//evil.test/offline',
    '/\\evil.test/offline',
    // The URL parser strips a tab or newline before it reads the host: `/\t/evil.test/x` IS
    // `//evil.test/x`, so a check made on the raw string passed another host.
    '/\t/evil.test/x',
    '/\n/evil.test/x',
    '/\r\\evil.test/x',
  ])(
    'pwa.offline.fallback set to %p is refused: an installable app owes an offline document',
    (fallback) => {
      const cause = causeOf(() =>
        defineConfig({
          name: 'myapp',
          // The cast IS the case: a hand-written `app.config.ts` is what this validator is for,
          // and a RELATIVE path is the one that reads as fine and resolves against whatever
          // document registered the worker — `/posts/1` + `offline` is `/posts/offline`.
          pwa: {
            enabled: true,
            name: 'My App',
            colors: COLORS,
            offline: { fallback: fallback as never },
          },
        }),
      );
      expect(cause).toContain('pwa.offline.fallback is required');
    },
  );

  // `//host` and `/\\host` start with `/` and are another host: the worker would precache that
  // file and serve it as this app's placeholder.
  test.each([
    ['image', 'https://cdn.test/x.png'],
    ['image', '//cdn.test/x.png'],
    ['font', '/\\cdn.test/f.woff2'],
    ['font', 'fonts/f.woff2'],
    ['image', '/\t/cdn.test/x.png'],
    ['font', '/.//cdn.test/f.woff2'],
  ] as const)(
    'pwa.offline.%s set to %p is refused: a placeholder is a path on this origin',
    (key, url) => {
      const cause = causeOf(() =>
        defineConfig({
          name: 'myapp',
          pwa: {
            enabled: true,
            name: 'My App',
            colors: COLORS,
            offline: { fallback: '/offline', [key]: url },
          },
        }),
      );
      expect(cause).toContain(`pwa.offline.${key} must be a path on this origin`);
    },
  );

  test('a same-origin image and font placeholder pass', () => {
    const config = defineConfig({
      name: 'myapp',
      pwa: {
        enabled: true,
        name: 'My App',
        colors: COLORS,
        offline: { fallback: '/offline', image: '/offline.svg', font: '/fonts/f.woff2' },
      },
    });
    expect(config.pwa.offline.image).toBe('/offline.svg');
    expect(config.pwa.offline.font).toBe('/fonts/f.woff2');
  });

  // `INBOX_RETENTION_KEYS`' rule, one section over: a third scheme or a third colour added to the
  // types with no row in the screened list is a value an app can leave blank.
  test('every scheme and colour the types declare is one validate screens', () => {
    const config = defineConfig({
      name: 'myapp',
      pwa: { enabled: true, name: 'My App', colors: COLORS, offline: { fallback: '/offline' } },
    });
    const colors = config.pwa.colors ?? expect.unreachable('the colours were dropped');
    // Widened, exactly as the retention test widens `INBOX_RETENTION_KEYS`: the constants are
    // `readonly ['light', 'dark']` and `Object.keys` answers `string[]`.
    const schemes: string[] = [...PWA_SCHEMES];
    const keys: string[] = [...PWA_COLOR_KEYS];
    expect(schemes.sort()).toEqual(Object.keys(colors).sort());
    expect(keys.sort()).toEqual(Object.keys(colors.light).sort());
    expect(keys.sort()).toEqual(Object.keys(colors.dark).sort());
  });
});

describe('isSameOriginPath — the one predicate for a URL precached as an offline answer', () => {
  test.each([
    '//evil.test/x',
    '/\\evil.test/x',
    // The host the predicate resolves against is another site's all the same.
    '//x.invalid/deck',
    '/\\x.invalid/deck',
    '/\t/evil.test/x',
    '/\n/evil.test/x',
    '/\r/evil.test/x',
    '/\u0000x',
    '/\u007fx',
    // A dot segment hides `//`: on this origin, with a pathname another reader takes as a host.
    '/.//evil.test/x',
    '/x/..//evil.test',
    'https://evil.test/x',
    'offline',
    '',
  ])('%p is refused', (value) => {
    expect(isSameOriginPath(value)).toBe(false);
  });

  test.each(['/', '/offline', '/icons/offline.png', '/a b', '/x?y=1#z', '/caf\u00e9'])(
    '%p is a path on this origin',
    (value) => {
      expect(isSameOriginPath(value)).toBe(true);
    },
  );

  test('a value that is not a string is refused', () => {
    expect(isSameOriginPath(undefined)).toBe(false);
    expect(isSameOriginPath(7)).toBe(false);
  });
});
