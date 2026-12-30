// An app's own icons in the manifest: which of the generated ones they replace, and the sets no
// browser would install from.

import { describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { planIcons } from './icons';
import type { ManifestIcon } from './manifest';
import { manifestIcons } from './own-icons';

const generated = planIcons({ sourceIcon: 'icon.png' }).manifestIcons;
const icon = (size: string, purpose?: ManifestIcon['purpose']): ManifestIcon => ({
  src: `/assets/${purpose ?? 'any'}-${size}.png`,
  sizes: size,
  type: 'image/png',
  ...(purpose === undefined ? {} : { purpose }),
});
const of = (icons: readonly ManifestIcon[], purpose: string) =>
  icons.filter((one) => (one.purpose ?? 'any') === purpose);

const refusal = (own: readonly ManifestIcon[], rest: readonly ManifestIcon[]): string => {
  try {
    manifestIcons(own, rest);
  } catch (error) {
    if (isUltimateError(error)) return `${error.code} ${error.cause} ${error.fix}`;
  }
  return 'accepted';
};

describe('manifestIcons', () => {
  test('an app with none of its own gets the generated ones as they are', () => {
    expect(manifestIcons([], generated)).toBe(generated);
    expect(manifestIcons([], [])).toEqual([]);
  });

  test('a purpose the app draws is its own whole, and the others are still generated', () => {
    const maskable = icon('512x512', 'maskable');
    const icons = manifestIcons([maskable], generated);
    expect(of(icons, 'maskable')).toEqual([maskable]);
    expect(of(icons, 'any')).toEqual(of(generated, 'any'));
    expect(of(icons, 'monochrome')).toEqual(of(generated, 'monochrome'));
  });

  test('every purpose drawn, in the order it was declared, with or without a source image', () => {
    const own = [
      icon('192x192', 'any'),
      icon('512x512'),
      icon('192x192', 'maskable'),
      icon('512x512', 'monochrome'),
    ];
    expect(manifestIcons(own, generated)).toEqual(own);
    expect(manifestIcons(own, [])).toEqual(own);
  });

  test.each([
    ['a vector', [icon('any')]],
    ['one file of both sizes', [icon('48x48 192X192 512x512')]],
  ])('%s covers what an install asks for', (_, own) => {
    expect(manifestIcons(own, [])).toEqual(own);
  });

  test('a set no browser installs from is refused, naming the sizes that are not there', () => {
    const one = refusal([icon('192x192')], generated);
    expect(one).toContain('X_PWA_ICON_MISSING');
    expect(one).toContain('without a 512x512 icon');
    // Added to the ones there are: alone, it would trade this refusal for the other size's.
    expect(one).toContain("icons: [/* the ones you have, and */ { src: '/assets/icon-512.png'");
    expect(one).toContain('apps/web/site/assets/');
    expect(one).not.toContain('apps/web/site/icon.png');

    const none = refusal([icon('512x512', 'maskable')], []);
    expect(none).toContain('without a 192x192 and a 512x512 icon');
    expect(none).toContain('apps/web/site/icon.png');
  });
});
