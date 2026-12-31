// The responsive image contract: what the markup promises. Two non-negotiables — modern
// formats are offered before the fallback, and the intrinsic width/height are always inlined
// so the browser reserves the box before the bytes arrive, keeping CLS at 0. Producing those
// bytes is `image-driver.ts`; nothing here decodes a pixel.

import { canEncode, finiteCount } from '@ultimat3/core';
import { imageQueryInvalid } from './errors';
import { currentStaticExport, isExportableSrc } from './static-export';
import { attributes, escapeXml } from './xml';

/** Ordered widest-first is wrong for `srcset`; browsers want ascending. */
export const DEFAULT_WIDTHS: readonly number[] = [320, 480, 640, 768, 1024, 1280, 1536, 1920];

/** Every modern format the markup can offer, most-preferred first. The original comes last. */
export const FORMAT_ORDER = ['avif', 'webp'] as const;

export type ModernFormat = (typeof FORMAT_ORDER)[number];

/**
 * What `responsiveImage` offers when the caller names no `formats`: the part of `FORMAT_ORDER`
 * the built-in pipeline can ENCODE, read off core's own capability list so the two cannot drift.
 *
 * A `<source>` is a promise the browser does not hedge: it picks the first type it supports and
 * never falls back from an error response. Offering AVIF by default made that pick a URL the
 * default driver answers with `X_IMAGE_UNSUPPORTED`. An app whose driver does encode AVIF — a
 * CDN — says so: `responsiveImage(input, { formats: FORMAT_ORDER })`.
 */
export const DEFAULT_FORMATS: readonly ModernFormat[] = FORMAT_ORDER.filter((format) =>
  canEncode(format),
);

export const MIME_TYPES: Readonly<Record<string, string>> = {
  avif: 'image/avif',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  svg: 'image/svg+xml',
};

export interface ImageInput {
  src: string;
  /** Intrinsic pixel dimensions. Required — this is what prevents layout shift. */
  width: number;
  height: number;
  /** Empty string only for decorative images. */
  alt: string;
  /** `sizes` attribute. Defaults to `100vw`, which is honest but conservative. */
  sizes?: string;
  /** LCP candidate: eager + high fetch priority + no lazy attribute. */
  priority?: boolean;
  /** Base64 data URI rendered behind the image while it loads. */
  blurDataUrl?: string;
}

export interface ImageSourceSet {
  readonly type: string;
  readonly srcset: string;
  readonly sizes: string;
}

export interface ResponsiveImage {
  readonly sources: readonly ImageSourceSet[];
  readonly img: {
    readonly src: string;
    readonly srcset: string;
    readonly sizes: string;
    readonly alt: string;
    readonly width: number;
    readonly height: number;
    readonly loading: 'lazy' | 'eager';
    readonly decoding: 'async' | 'sync';
    readonly fetchpriority: 'high' | 'auto';
    /** `aspect-ratio` plus the blur placeholder, when one was generated. */
    readonly style: string;
  };
}

export interface ResponsiveImageOptions {
  widths?: readonly number[];
  formats?: readonly ModernFormat[];
  /** Builds the URL for one variant. Defaults to `IMAGE_QUERY_KEYS` query parameters (`?w=&f=`). */
  urlFor?: (src: string, width: number, format?: string) => string;
}

/**
 * The one spelling of the transform query keys. `defaultUrlFor` writes them and
 * `parseImageQuery` reads them back — a literal `'w'` in one place and a literal `'w'` in the
 * other is how a rename of one silently stops answering the other's URLs.
 */
export const IMAGE_QUERY_KEYS = { width: 'w', format: 'f', quality: 'q' } as const;

function defaultUrlFor(src: string, width: number, format?: string): string {
  const separator = src.includes('?') ? '&' : '?';
  // Both keys read from IMAGE_QUERY_KEYS, never a literal 'w'/'f' — see the constant above.
  const widthParam = `${IMAGE_QUERY_KEYS.width}=${width}`;
  const formatParam = format === undefined ? '' : `&${IMAGE_QUERY_KEYS.format}=${format}`;
  return `${src}${separator}${widthParam}${formatParam}`;
}

/**
 * The variant URL while a static export renders: a FILE path the export writes, because a dumb
 * file server ignores `?w=&f=` and hands back the full original under a `<source type="image/webp">`.
 * `undefined` in a served process (no export installed) and for a remote `src`, which keep the
 * query URLs the media route — or a CDN — answers. A caller's own `urlFor` always wins.
 */
function exportUrlFor(src: string): ResponsiveImageOptions['urlFor'] {
  const exported = currentStaticExport();
  if (exported === undefined || !isExportableSrc(src)) return undefined;
  return (from, width, format) => exported.imageUrl({ src: from, width, format });
}

export interface ImageQuery {
  readonly width?: number | undefined;
  readonly format?: string | undefined;
  readonly quality?: number | undefined;
}

/**
 * `w` and `q` share one shape: digits only, so `/^[1-9]\d*$/` rejects an empty string, `"0"`, a
 * negative sign and a fractional point in a single test instead of four checks that could each
 * drift out of sync with the others.
 *
 * Digits alone are still not a number, which is why the range gate is here and not only in
 * `parseQuality`: 400 of them parse to `Infinity`, and `Infinity > 0` passes every positive-integer
 * test there is, so `?w=999…9` used to reach the driver as a width nothing can allocate.
 */
function parsePositiveInt(param: string, raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) throw imageQueryInvalid(param, raw, 'must be a positive integer');
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value)) {
    throw imageQueryInvalid(param, raw, 'is past the largest integer a pixel count can hold');
  }
  return value;
}

function parseQuality(raw: string): number {
  const quality = parsePositiveInt(IMAGE_QUERY_KEYS.quality, raw);
  if (quality > 100) throw imageQueryInvalid(IMAGE_QUERY_KEYS.quality, raw, 'must be 100 or less');
  return quality;
}

/**
 * A safe integer is not a servable width. `?w=99999999` clears every gate above and then asks the
 * encoder for a row buffer nothing can allocate — and on a surface that CACHES its output, each
 * distinct width mints a new stored object, so an unbounded `w` is unbounded writes as well as one
 * bad allocation. 8192 is past every display this can legitimately serve (`DEFAULT_SRCSET_WIDTHS`
 * tops out two orders below it).
 *
 * Hard, not configurable: the shape `packages/mcp/src/query-limits.ts:48-56` uses — a caller may
 * narrow a request by asking for less, never widen it by asking for more.
 */
export const MAX_IMAGE_WIDTH = 8192;

function parseWidth(raw: string): number {
  const width = parsePositiveInt(IMAGE_QUERY_KEYS.width, raw);
  if (width > MAX_IMAGE_WIDTH) {
    throw imageQueryInvalid(IMAGE_QUERY_KEYS.width, raw, `must be ${MAX_IMAGE_WIDTH} or less`);
  }
  return width;
}

/**
 * Naming no *real* format is deliberately not refused here: `image-driver.ts`'s
 * `requestedFormat` already owns "is this an encodable format", and throwing in two places
 * would give one bad URL two different error codes depending on which module ran first. This
 * only refuses the one thing that is unambiguously this module's fact — the key was present and
 * empty.
 */
function parseFormat(raw: string): string {
  if (raw === '')
    throw imageQueryInvalid(IMAGE_QUERY_KEYS.format, raw, 'must be a non-empty string');
  return raw;
}

/**
 * `null` means no transform was asked for — a plain asset read, not a bad request. An
 * asked-for-but-unusable value throws instead, because silently serving the full-size
 * original against a `?w=320` URL is the layout shift this contract exists to prevent.
 */
export function parseImageQuery(params: URLSearchParams): ImageQuery | null {
  const rawWidth = params.get(IMAGE_QUERY_KEYS.width);
  const rawFormat = params.get(IMAGE_QUERY_KEYS.format);
  const rawQuality = params.get(IMAGE_QUERY_KEYS.quality);
  if (rawWidth === null && rawFormat === null && rawQuality === null) return null;

  return {
    ...(rawWidth === null ? {} : { width: parseWidth(rawWidth) }),
    ...(rawFormat === null ? {} : { format: parseFormat(rawFormat) }),
    ...(rawQuality === null ? {} : { quality: parseQuality(rawQuality) }),
  };
}

/**
 * Never upscale, and never mint what `parseImageQuery` refuses: candidates are whole pixel counts
 * from 1 to the intrinsic width or `MAX_IMAGE_WIDTH`, whichever is smaller, and that cap closes
 * the list. A 10,000-wide source used to put `?w=10000` in its own `srcset` — the widest
 * candidate, the one a large display picks, answered `X_IMAGE_QUERY_INVALID`.
 *
 * The intrinsic width is floored (an SVG may measure a fraction) and then has to BE a size: `NaN`
 * fails every comparison below, so it came back as the only candidate and went out as `?w=NaN`.
 */
export function usableWidths(intrinsic: number, widths: readonly number[]): readonly number[] {
  const cap = Math.min(
    finiteCount('usableWidths', 'intrinsic', Math.floor(intrinsic), 1),
    MAX_IMAGE_WIDTH,
  );
  const usable = widths.filter((width) => Number.isInteger(width) && width >= 1 && width <= cap);
  return usable.includes(cap) ? usable : [...usable, cap];
}

/** The widest candidate, or `undefined` for an empty list — never `Math.max()`'s `-Infinity`. */
function largestOf(widths: readonly number[]): number | undefined {
  return widths.length === 0 ? undefined : Math.max(...widths);
}

/**
 * A URL as one `srcset` candidate. The list is cut at whitespace, and a comma at either end of a URL
 * is the list's own, so a file named `my photo.jpg` was a candidate no browser could read. Written
 * the way the browser sends them; `src`, which holds one URL, needs neither. Around it a browser
 * drops whitespace, so here it goes as well.
 */
const candidateUrl = (url: string): string =>
  url.trim().replace(/\s/g, encodeURIComponent).replace(/^,|,$/g, '%2C');

export function srcsetFor(
  input: ImageInput,
  widths: readonly number[],
  format: string | undefined,
  urlFor: NonNullable<ResponsiveImageOptions['urlFor']>,
): string {
  return widths
    .map((width) => `${candidateUrl(urlFor(input.src, width, format))} ${width}w`)
    .join(', ');
}

/** The declared MIME type, else the conventional `image/<format>`. Own keys only. */
function mimeTypeFor(format: string): string {
  return Object.hasOwn(MIME_TYPES, format) ? (MIME_TYPES[format] as string) : `image/${format}`;
}

export function responsiveImage(
  input: ImageInput,
  options: ResponsiveImageOptions = {},
): ResponsiveImage {
  const urlFor = options.urlFor ?? exportUrlFor(input.src) ?? defaultUrlFor;
  const widths = usableWidths(input.width, options.widths ?? DEFAULT_WIDTHS);
  const sizes = input.sizes ?? '100vw';
  const formats = options.formats ?? DEFAULT_FORMATS;

  const sources: ImageSourceSet[] = formats.map((format) => ({
    // `Object.hasOwn`, never a bare index: `MIME_TYPES` is a `{}`-prototyped literal, so an
    // unlisted format spelled `constructor` or `toString` rendered a function into the one
    // attribute a browser reads to decide whether to fetch the candidate at all.
    type: mimeTypeFor(format),
    srcset: srcsetFor(input, widths, format, urlFor),
    sizes,
  }));

  const style = [
    `aspect-ratio:${input.width}/${input.height}`,
    input.blurDataUrl === undefined
      ? ''
      : `background-image:url(${input.blurDataUrl});background-size:cover`,
  ]
    .filter((part) => part !== '')
    .join(';');

  return {
    sources,
    img: {
      // `Math.max`, not the last element: `usableWidths` preserves the CALLER's order, so the
      // tail was the largest only because `DEFAULT_WIDTHS` happens to ascend. `widths: [1200, 640]`
      // handed every no-`srcset` browser the 640 variant of a 1200-wide image.
      src: urlFor(input.src, largestOf(widths) ?? input.width, undefined),
      srcset: srcsetFor(input, widths, undefined, urlFor),
      sizes,
      alt: input.alt,
      width: input.width,
      height: input.height,
      loading: input.priority === true ? 'eager' : 'lazy',
      decoding: input.priority === true ? 'sync' : 'async',
      fetchpriority: input.priority === true ? 'high' : 'auto',
      style,
    },
  };
}

/** `<picture>`: each offered modern format in order, then the original as the `<img>`. */
export function renderPicture(image: ResponsiveImage): string {
  const sources = image.sources
    .map(
      (source) =>
        `<source${attributes({ type: source.type, srcset: source.srcset, sizes: source.sizes })}>`,
    )
    .join('');
  const img = image.img;
  return `<picture>${sources}<img${attributes({
    src: img.src,
    srcset: img.srcset,
    sizes: img.sizes,
    alt: img.alt,
    width: String(img.width),
    height: String(img.height),
    loading: img.loading,
    decoding: img.decoding,
    fetchpriority: img.fetchpriority,
    style: img.style,
  })}></picture>`;
}

/** Escapes a data URI for inline `style`, for callers assembling their own tags. */
export function inlineBlur(dataUrl: string): string {
  return escapeXml(`background-image:url(${dataUrl});background-size:cover`);
}
