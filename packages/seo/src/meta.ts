// The typed metadata model and its rendering to head tags. Nothing here reaches
// for a global default: a route that does not declare a description does not get
// one, it fails the build (see validate.ts).

import { ogImageConflict, refreshInvalid } from './errors';
import { type HeadLink, linkTags } from './links';
import { hreflangTag, type MetaLocalization, ogLocaleTag } from './locale-tags';
import { currentStaticExport } from './static-export';
import { authoredUrl, pageAddress } from './xml';

/**
 * Search results truncate past these; `validate.ts` enforces both, and only these two exist for
 * that reason — a `DESCRIPTION_MIN_LENGTH` shipped here with no validator reading it, so the
 * comment promised a gate that never ran. A bound with no enforcer does not ship.
 */
export const TITLE_MAX_LENGTH = 60;
export const DESCRIPTION_MAX_LENGTH = 160;

export interface RobotsDirectives {
  index?: boolean;
  follow?: boolean;
  maxSnippet?: number;
  maxImagePreview?: 'none' | 'standard' | 'large';
  maxVideoPreview?: number;
  noarchive?: boolean;
}

export interface OpenGraphImage {
  url: string;
  /** 1200x630 is the card size every platform crops from. */
  width?: number;
  height?: number;
  alt?: string;
  type?: string;
}

interface OpenGraphFields {
  type?: 'website' | 'article' | 'profile' | 'product' | 'video.other';
  title?: string;
  description?: string;
  url?: string;
  siteName?: string;
  locale?: string;
  publishedTime?: string;
  modifiedTime?: string;
  author?: string;
  section?: string;
  tags?: readonly string[];
}

/**
 * The card's picture: a URL you host (`image`), or a `site/` page the static build photographs at
 * 1200 x 630 (`capture: '/og/post/hello'`, a concrete path) — one or the other, never both, which
 * the type refuses. A captured card is written to `/_og/<path>.png` and stamped as `og:image` with
 * its size by `x build --target static`; a served document carries no `og:image` for it, because
 * the container holds neither the export's PNG nor a browser to take one, and an `og:image` naming
 * a file nothing serves is a broken preview a crawler caches. Served, the card is `image`'s.
 */
export type OpenGraph = OpenGraphFields &
  (
    | { image?: string | OpenGraphImage; capture?: undefined }
    | { capture: string; image?: undefined }
  );

export interface TwitterCard {
  card?: 'summary' | 'summary_large_image' | 'app' | 'player';
  site?: string;
  creator?: string;
  image?: string;
  imageAlt?: string;
}

export interface AlternateLocale {
  /** BCP-47 tag, or `x-default`. */
  hreflang: string;
  href: string;
}

export interface ThemeColor {
  /** Any CSS colour. Pull it from @ultimat3/ui's tokens at the call site. */
  color: string;
  scheme?: 'light' | 'dark';
}

export interface RouteMeta {
  title?: string;
  /** `'%s — Ultimate'`. Applied unless the title already contains the brand. */
  titleTemplate?: string;
  description?: string;
  canonical?: string;
  robots?: RobotsDirectives;
  /**
   * The social card opt-in for a document that may NOT be indexed. `robots: { index: false }`
   * withdraws every `og:*`, `article:*` and `twitter:*` tag; a route declaring `socialCard: true`
   * gets the card anyway — emitted exactly as an indexable document's, declared values winning and
   * the derived ones coming with it. The robots directives are never touched by this field.
   */
  socialCard?: boolean;
  og?: OpenGraph;
  twitter?: TwitterCard;
  /** One entry per locale. `x-default` is added automatically when absent. */
  alternates?: readonly AlternateLocale[];
  /** The href `x-default` points at. Defaults to the canonical. */
  xDefault?: string;
  /** Adds `viewport-fit=cover` to the document viewport. Omit to keep the default viewport. */
  viewport?: 'cover';
  /** Browser color scheme for the initial document. Omit to advertise `light dark`. */
  colorScheme?: 'light' | 'dark';
  themeColor?: readonly ThemeColor[];
  /** JSON-LD nodes from `ld.*`. Rendered as one script tag per node. */
  ld?: readonly Readonly<Record<string, unknown>>[];
  /**
   * Extra `<link>` tags for `<head>`, in order: a font preload, a preconnect, a feed. An href is a
   * path or an http(s) URL, a preload names `as`, a font preload names `crossorigin` — anything
   * else is `X_SEO_LINK_INVALID`. Never absolutised: a preload must hit the origin the page did.
   */
  links?: readonly HeadLink[];
  /**
   * `<meta http-equiv="refresh">` in the head: the page reloads itself after `seconds`, or goes to
   * `url`, a path on this origin. A page polling a short server-side process with no script (a
   * return page after an external checkout). Anything else is `X_SEO_REFRESH_INVALID`.
   */
  refresh?: RefreshDirective;
}

export interface RefreshDirective {
  /** A whole number, 0 to `REFRESH_MAX_SECONDS`. */
  readonly seconds: number;
  /** A path on this origin: one leading `/`, no whitespace. Omitted: the page reloads itself. */
  readonly url?: string;
}

/** A day: a longer wait is not a poll, and a page left open that long is better reloaded by hand. */
export const REFRESH_MAX_SECONDS = 86_400;

/** One `/`, then neither a second `/` nor a backslash (a protocol-relative host), and no whitespace. */
const SAME_ORIGIN_PATH = /^\/(?![/\\])[^\s\\]*$/;

function refreshTag(refresh: RefreshDirective): HeadTag {
  const { seconds, url } = refresh;
  const stated = `{ seconds: ${String(seconds)}${url === undefined ? '' : `, url: ${JSON.stringify(url)}`} }`;
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > REFRESH_MAX_SECONDS) {
    throw refreshInvalid(
      stated,
      `is not a whole number of seconds from 0 to ${REFRESH_MAX_SECONDS}`,
    );
  }
  if (url !== undefined && !SAME_ORIGIN_PATH.test(url)) {
    throw refreshInvalid(stated, 'names a url that is not a path on this origin');
  }
  const content = url === undefined ? String(seconds) : `${String(seconds)};url=${url}`;
  return { tag: 'meta', attrs: { 'http-equiv': 'refresh', content } };
}

export interface HeadTag {
  readonly tag: 'title' | 'meta' | 'link' | 'script';
  readonly attrs: Readonly<Record<string, string>>;
  /**
   * Text content, raw. Escaping is the RENDERER's — `@ultimat3/render`'s `renderHead` picks the
   * rule from the element and, for a `type` ending in `json`, from the fact that the body is data.
   * Escaping here would double-escape there, and a second escaper is how one of them ends up
   * missing a character.
   */
  readonly text?: string;
}

export interface RenderMetaOptions {
  /** Absolutises canonical, og:url, and alternates. */
  baseUrl?: string;
  /** Resolved path, used when `canonical` is omitted. */
  path?: string;
  /**
   * The document's locale and the page in every routed locale. Given, and the route declares no
   * `alternates` of its own, the full hreflang cluster is emitted — every locale plus `x-default` —
   * with `og:locale` and one `og:locale:alternate` per other locale. A cluster of one is none.
   */
  localization?: MetaLocalization;
}

/**
 * The hreflang set a route did not have to write: one entry per locale, BCP 47 region form, and
 * `x-default` naming the default locale's page. Empty for a single-locale app — an hreflang cluster
 * of one tells a crawler nothing and costs every document a tag.
 */
export function localizedAlternates(
  localization: MetaLocalization | undefined,
): readonly AlternateLocale[] {
  if (localization === undefined || localization.alternates.length < 2) return [];
  const cluster = localization.alternates.map((page) => ({
    hreflang: hreflangTag(page.locale),
    href: page.path,
  }));
  const fallback = localization.alternates.find(
    (page) => page.locale === localization.defaultLocale,
  );
  return fallback === undefined
    ? cluster
    : [...cluster, { hreflang: 'x-default', href: fallback.path }];
}

/** One separator a title template puts between the slot and the brand. */
const TEMPLATE_SEPARATOR = /[\s\-–—|·:>/]/;

/**
 * The template's BRAND: the slot removed and the separators around it stripped, so the
 * containment test reads it: `'%s — Ultimate'` means the brand is `Ultimate`, not `— Ultimate`.
 * Two index walks, never `/^[…]+|[…]+$/g`: its trailing half retried a separator run from each
 * character of it — 9.2 s on a template of 100k spaces (CodeQL polynomial-redos).
 */
export function templateBrand(template: string): string {
  const text = template.replace(TITLE_SLOT, '');
  let start = 0;
  let end = text.length;
  while (start < end && TEMPLATE_SEPARATOR.test(text[start] ?? '')) start += 1;
  while (end > start && TEMPLATE_SEPARATOR.test(text[end - 1] ?? '')) end -= 1;
  return text.slice(start, end);
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

const isWordCharacter = (char: string | undefined): boolean =>
  char !== undefined && WORD_CHARACTER.test(char);

/**
 * `word` standing alone in `text`: `\b`, but for every script. `'Ultimately fast'.includes(
 * 'Ultimate')` is true, so that page shipped with no brand at all. A side of the word that is not
 * itself a letter or digit (`C++`) needs no boundary, exactly as `\b` would not find one there.
 */
function containsWord(text: string, word: string): boolean {
  const [first, last] = [[...word][0], [...word].at(-1)];
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    const before = [...text.slice(0, at)].at(-1);
    const after = [...text.slice(at + word.length)][0];
    const opens = !isWordCharacter(first) || !isWordCharacter(before);
    const closes = !isWordCharacter(last) || !isWordCharacter(after);
    if (opens && closes) return true;
  }
  return false;
}

/** Where the page's own title goes. Case-sensitive: `%S` names no slot, and neither does absence. */
export const TITLE_SLOT = '%s';

/**
 * The containment was `template.includes(title)` — inverted, so it only ever answered true when
 * the title EQUALLED the brand. `applyTitleTemplate('About Ultimate', '%s — Ultimate')` produced
 * `'About Ultimate — Ultimate'`, which `validate.ts` then measured against `TITLE_MAX_LENGTH`.
 */
export function applyTitleTemplate(title: string, template?: string): string {
  if (template === undefined || template === '') return title;
  // No slot, nothing to apply: `'Ultimate'.replace('%s', title)` is a no-op that returned the
  // BRAND and threw the page's own title away, on every route in the app. Total on purpose —
  // `renderMeta` runs per request, so the refusal belongs in `validate.ts`'s build gate, where it
  // can name the file.
  if (!template.includes(TITLE_SLOT)) return title;
  const brand = templateBrand(template);
  if (brand !== '' && containsWord(title, brand)) return title;
  // A FUNCTION as the replacement, never the string: `replace` expands `$$`, `$&` and `$'` in a
  // replacement literal, and a title is app data — "Save $$ on shoes" rendered one dollar.
  return template.replace(TITLE_SLOT, () => title);
}

export function robotsContent(directives: RobotsDirectives): string {
  const parts: string[] = [
    directives.index === false ? 'noindex' : 'index',
    directives.follow === false ? 'nofollow' : 'follow',
  ];
  if (directives.noarchive === true) parts.push('noarchive');
  if (directives.maxSnippet !== undefined) parts.push(`max-snippet:${directives.maxSnippet}`);
  if (directives.maxImagePreview !== undefined) {
    parts.push(`max-image-preview:${directives.maxImagePreview}`);
  }
  if (directives.maxVideoPreview !== undefined) {
    parts.push(`max-video-preview:${directives.maxVideoPreview}`);
  }
  return parts.join(',');
}

/**
 * Full alternate set including `x-default`, which tells search engines which
 * URL to serve when no declared locale matches the user. Omitting it is the most
 * common i18n SEO bug, so it is added rather than merely allowed.
 */
export function hreflangSet(
  alternates: readonly AlternateLocale[],
  fallbackHref: string | undefined,
): readonly AlternateLocale[] {
  if (alternates.length === 0) return [];
  const hasDefault = alternates.some((entry) => entry.hreflang === 'x-default');
  if (hasDefault) return alternates;
  const href = fallbackHref ?? alternates[0]?.href;
  return href === undefined ? alternates : [...alternates, { hreflang: 'x-default', href }];
}

/**
 * The card a link preview is built from: `og:*`, `article:*`, `twitter:*`.
 *
 * Withdrawn from a document that may not be INDEXED: `robots: { index: false }` is a page its
 * author keeps out of a search result — behind sign-in, an error, or a draft — and a card for it
 * publishes the title and description the `noindex` was hiding. A route that wants the card anyway
 * says so ONCE, with `socialCard: true`, and then gets exactly the card an indexable document
 * gets: declared values win, the derived ones come with it. That field never touches the robots
 * directives, so the route stays noindex.
 */
function socialTags(
  meta: RouteMeta,
  localization: MetaLocalization | undefined,
  canonicalHref: string | undefined,
  abs: (value: string) => string,
  /** A picture's address, which may name another host where the page's own never does. */
  picture: (value: string) => string,
): readonly HeadTag[] {
  if (meta.robots?.index === false && meta.socialCard !== true) return [];
  const tags: HeadTag[] = [];
  const og = meta.og ?? {};
  const ogLocale =
    og.locale ?? (localization === undefined ? undefined : ogLocaleTag(localization.locale));
  const ogEntries: Array<[string, string | undefined]> = [
    ['og:type', og.type ?? 'website'],
    ['og:title', og.title ?? meta.title],
    ['og:description', og.description ?? meta.description],
    ['og:url', og.url === undefined ? canonicalHref : abs(og.url)],
    ['og:site_name', og.siteName],
    ['og:locale', ogLocale],
  ];
  for (const [property, content] of ogEntries) {
    if (content !== undefined) tags.push({ tag: 'meta', attrs: { property, content } });
  }
  // Every OTHER locale the page exists in — a repeatable property, which `@ultimat3/render`'s head
  // dedupe keys by content as well (`head-seo.ts`), so N alternates do not collapse to the last.
  if (localization !== undefined && localization.alternates.length > 1) {
    for (const page of localization.alternates) {
      if (page.locale === localization.locale) continue;
      tags.push({
        tag: 'meta',
        attrs: { property: 'og:locale:alternate', content: ogLocaleTag(page.locale) },
      });
    }
  }
  // A capture is the export's to publish (`static-export.ts`); served, it has no file to name.
  if (og.image !== undefined && og.capture !== undefined) throw ogImageConflict();
  const declared =
    og.capture === undefined ? og.image : currentStaticExport()?.cardImage(og.capture);
  if (declared !== undefined) {
    const image = typeof declared === 'string' ? { url: declared } : declared;
    tags.push({ tag: 'meta', attrs: { property: 'og:image', content: picture(image.url) } });
    if (image.width !== undefined) {
      tags.push({
        tag: 'meta',
        attrs: { property: 'og:image:width', content: String(image.width) },
      });
    }
    if (image.height !== undefined) {
      tags.push({
        tag: 'meta',
        attrs: { property: 'og:image:height', content: String(image.height) },
      });
    }
    if (image.alt !== undefined) {
      tags.push({ tag: 'meta', attrs: { property: 'og:image:alt', content: image.alt } });
    }
  }
  if (og.type === 'article') {
    const articleEntries: Array<[string, string | undefined]> = [
      ['article:published_time', og.publishedTime],
      ['article:modified_time', og.modifiedTime],
      ['article:author', og.author],
      ['article:section', og.section],
    ];
    for (const [property, content] of articleEntries) {
      if (content !== undefined) tags.push({ tag: 'meta', attrs: { property, content } });
    }
    for (const tag of og.tags ?? []) {
      tags.push({ tag: 'meta', attrs: { property: 'article:tag', content: tag } });
    }
  }

  // --- Twitter ---------------------------------------------------------------
  const twitter = meta.twitter ?? {};
  const twitterEntries: Array<[string, string | undefined]> = [
    ['twitter:card', twitter.card ?? (declared === undefined ? 'summary' : 'summary_large_image')],
    ['twitter:site', twitter.site],
    ['twitter:creator', twitter.creator],
    ['twitter:title', og.title ?? meta.title],
    ['twitter:description', og.description ?? meta.description],
    ['twitter:image', twitter.image === undefined ? undefined : picture(twitter.image)],
    ['twitter:image:alt', twitter.imageAlt],
  ];
  for (const [name, content] of twitterEntries) {
    if (content !== undefined) tags.push({ tag: 'meta', attrs: { name, content } });
  }
  return tags;
}

export function renderMeta(meta: RouteMeta, options: RenderMetaOptions = {}): readonly HeadTag[] {
  const tags: HeadTag[] = [];
  const abs = (value: string): string =>
    options.baseUrl === undefined ? value : pageAddress(options.baseUrl, options.path, value);

  const canonical = meta.canonical ?? (options.path === undefined ? undefined : options.path);
  const canonicalHref = canonical === undefined ? undefined : abs(canonical);

  if (meta.title !== undefined) {
    tags.push({
      tag: 'title',
      attrs: {},
      text: applyTitleTemplate(meta.title, meta.titleTemplate),
    });
  }
  if (meta.description !== undefined) {
    tags.push({ tag: 'meta', attrs: { name: 'description', content: meta.description } });
  }
  if (canonicalHref !== undefined) {
    tags.push({ tag: 'link', attrs: { rel: 'canonical', href: canonicalHref } });
  }
  tags.push({
    tag: 'meta',
    attrs: { name: 'robots', content: robotsContent(meta.robots ?? {}) },
  });
  if (meta.refresh !== undefined) tags.push(refreshTag(meta.refresh));

  const localization = options.localization;
  const picture = (value: string): string =>
    options.baseUrl === undefined ? value : authoredUrl(options.baseUrl, value);
  tags.push(...socialTags(meta, localization, canonicalHref, abs, picture));

  // --- hreflang --------------------------------------------------------------
  // A route's own `alternates` win whole; otherwise the cluster comes from the routed locales.
  const declared = meta.alternates ?? [];
  const alternates = declared.length > 0 ? declared : localizedAlternates(localization);
  for (const alternate of hreflangSet(alternates, meta.xDefault ?? canonicalHref)) {
    tags.push({
      tag: 'link',
      attrs: { rel: 'alternate', hreflang: alternate.hreflang, href: abs(alternate.href) },
    });
  }

  // --- the route's own links --------------------------------------------------
  tags.push(...linkTags(meta.links ?? []));

  // --- theme-color per colour scheme ----------------------------------------
  for (const entry of meta.themeColor ?? []) {
    tags.push({
      tag: 'meta',
      attrs:
        entry.scheme === undefined
          ? { name: 'theme-color', content: entry.color }
          : {
              name: 'theme-color',
              media: `(prefers-color-scheme: ${entry.scheme})`,
              content: entry.color,
            },
    });
  }

  // --- JSON-LD ---------------------------------------------------------------
  for (const node of meta.ld ?? []) {
    tags.push({
      tag: 'script',
      attrs: { type: 'application/ld+json' },
      text: JSON.stringify(node),
    });
  }

  return tags;
}

// `renderHeadTags` lived here and was deleted `As of 2026-08`. It serialised these tags to HTML,
// nothing called it, and its escaping was WEAKER than the path every document actually takes
// (`@ultimat3/render`'s `renderHead`): it neutralised `</` and not `<!--<script>`, and it applied
// that code-shaped rule to a JSON body where the total `\uXXXX` rule is available and cannot be
// got wrong. Exported and vulnerable is a trap — it looks authoritative because it lives in the
// package named `seo`. This module CONSTRUCTS head tags; serialising them is tier 4's job, and
// there is now one way to do it. seo cannot borrow render's escapers either: render is tier 4.
