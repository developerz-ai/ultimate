/**
 * The icons an app drew itself (`pwa.icons` in `app.config.ts`) beside the ones generated from its
 * one source image. A purpose the app draws is the app's whole: a launcher picks among the sizes of
 * one purpose, and drawn ones mixed with shrunk ones would be two pictures of one app. A purpose it
 * does not draw is generated as before.
 */

import { PwaIconMissingError } from './errors';
import type { ManifestIcon } from './manifest';

/** What Chrome asks of the `any` icons before it offers to install: one of each. */
const INSTALL_SIZES = [192, 512] as const;

const purposeOf = (icon: ManifestIcon): NonNullable<ManifestIcon['purpose']> =>
  icon.purpose ?? 'any';

/** `sizes` is a list, `'192x192 512x512'`; a vector says `'any'`, which is every size. */
const covers = (icon: ManifestIcon, size: number): boolean =>
  icon.sizes
    .toLowerCase()
    .split(/\s+/)
    .some((one) => one === 'any' || one === `${size}x${size}`);

/** The manifest's `icons`. With none of its own an app gets the generated ones, untouched. */
export function manifestIcons(
  own: readonly ManifestIcon[],
  generated: readonly ManifestIcon[],
): readonly ManifestIcon[] {
  if (own.length === 0) return generated;
  const drawn = new Set(own.map(purposeOf));
  const icons = [...own, ...generated.filter((icon) => !drawn.has(purposeOf(icon)))];
  const plain = icons.filter((icon) => purposeOf(icon) === 'any');
  const missing = INSTALL_SIZES.filter((size) => !plain.some((icon) => covers(icon, size)));
  if (missing.length === 0) return icons;
  const sizes = missing.map((size) => `${size}x${size}`);
  throw new PwaIconMissingError(
    `pwa.icons leaves the manifest without a ${sizes.join(' and a ')} icon of purpose "any", so a browser would not offer to install the app`,
    `pwa: { icons: [/* the ones you have, and */ ${sizes.map((size) => `{ src: '/assets/icon-${size.split('x')[0]}.png', sizes: '${size}', type: 'image/png' }`).join(', ')}] }   // in app.config.ts, each src a file you put in apps/web/site/assets/${drawn.has('any') ? '' : ' — or add a 1024x1024 square PNG at apps/web/site/icon.png, which they are generated from'}`,
  );
}
